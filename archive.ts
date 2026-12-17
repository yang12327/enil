// archive.jsonl 的讀與寫：LINE 對次要裝置只留約兩週，更早的只剩我們自己存的這份（見 CLAUDE.md）。
// 整份留在記憶體，只有 daemon 會寫，所以讀寫都要走這裡 —— 別處直接寫檔，大小變了才會重讀。
import { appendFileSync, closeSync, fstatSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { ARCHIVE_FILE } from "./paths.js";
import type { Msg } from "./line.js";
import { openText, requireVault, seal } from "./vault.js";
import { VaultError } from "./vault-store.js";

/**
 * 把存檔的一行併進去。同一個 id 可能有好幾筆（重連重寫、編輯後的新版）：內容用最後一個解得開的版本，
 * 全部都解不開才用最後一筆。時間用第一筆 —— 編輯不該讓訊息換位置，不然往前翻頁會漏掉或重複。
 */
export function addVersion(byId: Map<string, Msg>, m: Msg): void {
  const first = byId.get(m.id);
  if (!first) byId.set(m.id, m);
  else if (!m.decryptFailed || first.decryptFailed) byId.set(m.id, { ...m, time: first.time });
}

/**
 * 某聊天室時間 ≤ edge 的最新 count 則，舊到新，不含 skip 裡的 id。補上 archived: true ——
 * 那是存檔當下的快照：沒有後來的已讀數、表情、收回，也不能 download（daemon 沒有它的原始資料）。
 */
export function olderFrom(lines: readonly string[], chat: string, edge: number, count: number, skip: Set<string>): (Msg & { archived: true })[] {
  const byId = new Map<string, Msg>();
  for (const l of lines) {
    if (!l.includes(chat)) continue; // 先粗篩，省掉大部分 JSON.parse
    try {
      const m = JSON.parse(l) as Msg;
      if (m.chat === chat && !skip.has(m.id)) addVersion(byId, m);
    } catch { /* 壞掉的一行 */ }
  }
  return [...byId.values()].filter((m) => m.time <= edge)
    .sort((a, b) => a.time - b.time).slice(-count).map((m) => ({ ...m, archived: true }));
}

/** 存檔裡某則訊息的時間。往前翻頁的錨點是 archive 來的訊息時，daemon 只能從這裡知道它多舊。 */
export function timeIn(lines: readonly string[], id: string): number | undefined {
  for (const l of lines) {
    if (!l.includes(id)) continue;
    try {
      const m = JSON.parse(l) as Msg;
      if (m.id === id) return m.time;
    } catch { /* 壞掉的一行 */ }
  }
}

/** 記憶體裡的存檔（已經解開），與它對應的檔案大小（位元組）。bad：加密過但解不開的行數，那些不在 lines 裡。 */
let cache: { lines: string[]; size: number; bad: number } | undefined;

/**
 * 整份存檔，一行一個元素。還沒有存檔是空的，有卻讀不了、或加密了但沒有鑰匙就丟錯。檔案大小跟快取記的一樣就不重讀。回傳的是快取本身，不能改。
 * 個別幾行解不開（寫到一半斷電、別把鑰匙）不擋整份，行數在 unreadableLines()，給結果時要一起講。
 * 只看大小：只有 daemon 會寫這個檔，別人把它改成一樣大的內容看不出來，要重開 daemon。
 * ponytail: 每次仍整份掃過。大到有感再按聊天室建索引。
 */
export function readArchive(): readonly string[] {
  requireVault(); // 還沒有存檔、或整份是明文時也一樣，跟其他操作一致
  try {
    if (cache?.size !== statSync(ARCHIVE_FILE).size) {
      const raw = readFileSync(ARCHIVE_FILE);
      const rows = raw.toString("utf8").split("\n");
      if (rows.at(-1) === "") rows.pop(); // 檔尾的換行，不是一行
      const lines: string[] = [];
      for (const row of rows) {
        try { lines.push(openText("archive", row)); } catch (err) { if (err instanceof VaultError) throw err; }
      }
      const bad = rows.length - lines.length;
      if (bad) console.warn(`⚠️  存檔有 ${bad} 行解不開（寫到一半中斷，或用別把鑰匙加密的），那幾行原樣留著`);
      cache = { lines, size: raw.length, bad };
    }
    return cache.lines;
  } catch (err) {
    cache = undefined;
    if (err instanceof VaultError) throw err;
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error(`存檔讀不了：${(err as Error).message}`);
  }
}

/** 存檔裡解不開的行數。 */
export const unreadableLines = (): number => cache?.bad ?? 0;

/** 同 readArchive()，但讀不了也當成空的：history 這些沒有存檔也要能動。 */
export function archiveLines(): readonly string[] {
  try { return readArchive(); } catch { return []; }
}

/** 存一則，同時加進記憶體，回傳那一行（沒加密的樣子）。寫不進去就丟錯，記憶體不會多出硬碟沒有的東西。 */
export function appendArchive(m: Msg): string {
  const line = JSON.stringify(m);
  const stored = seal("archive", line);
  const fd = openSync(ARCHIVE_FILE, "a+", 0o600); // 訊息內文是隱私，建檔就 0600
  try {
    // 上次寫到一半就斷電的話，檔尾是沒有換行的半行。直接接上去，這一則會跟它黏成一行壞掉。
    const { size } = fstatSync(fd);
    if (cache?.size !== size) cache = undefined; // 檔案被換過，寫完可能剛好又一樣大，舊的要先丟掉
    const last = Buffer.alloc(1);
    const torn = size > 0 && readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a;
    const data = (torn ? "\n" : "") + stored + "\n";
    appendFileSync(fd, data);
    // 大小用算的，不重新問檔案：中間有別人寫入的話，下次讀取大小對不上就會重讀。
    if (cache) {
      cache.lines.push(line);
      cache.size = size + Buffer.byteLength(data);
    }
    return line;
  } finally {
    closeSync(fd);
  }
}
