// archive.jsonl 的讀與寫：LINE 對次要裝置只留約兩週，更早的只剩我們自己存的這份（見 CLAUDE.md）。
// 整份留在記憶體，只有 daemon 會寫，所以讀寫都要走這裡 —— 別處直接寫檔，大小變了才會重讀。
import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { ARCHIVE_FILE, IMPORTS_DIR, replaceFile } from "./paths.js";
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

/** 固定的先後：同一毫秒的也要排得出來，翻頁才不會漏或重複。 */
export const byPlace = (a: Msg, b: Msg) => a.time - b.time || a.id.length - b.id.length || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** 某聊天室存過的每一則，舊到新。 */
export function roomOf(lines: readonly string[], chat: string): Msg[] {
  const byId = new Map<string, Msg>();
  for (const l of lines) {
    if (!l.includes(chat)) continue; // 先粗篩，省掉大部分 JSON.parse
    try {
      const m = JSON.parse(l) as Msg;
      if (m.chat === chat) addVersion(byId, m);
    } catch { /* 壞掉的一行 */ }
  }
  return [...byId.values()].sort(byPlace);
}

/** 記憶體裡的存檔（已經解開），與它對應的檔案大小（位元組）。bad：加密過但解不開的行數，那些不在 lines 裡。 */
let cache: { lines: string[]; size: number; bad: number } | undefined;

function linesOf(raw: Buffer): string[] {
  const lines = raw.toString("utf8").split("\n");
  if (lines.at(-1) === "") lines.pop(); // 檔尾的換行，不是一行
  return lines;
}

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
      const rows = linesOf(raw);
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

// ------------------------------------------------------------------ 匯入的批次

// 一批一個檔：第一行是說明，後面一則一行；加密開著時每一行各自加密。撤回就是搬到 removed/。archive.jsonl 完全不動。
const REMOVED_DIR = join(IMPORTS_DIR, "removed");
const batchFile = (id: string, removed: boolean) => join(removed ? REMOVED_DIR : IMPORTS_DIR, `${id}.jsonl`);

/** 有哪些批次，沒有順序。 */
export function batchFiles(): { id: string; removed: boolean }[] {
  return [false, true].flatMap((removed) => {
    let names: string[] = [];
    try { names = readdirSync(removed ? REMOVED_DIR : IMPORTS_DIR); } catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
    return names.filter((n) => n.endsWith(".jsonl")).map((n) => ({ id: n.slice(0, -6), removed }));
  });
}

/** 某一批的檔案內容有問題。沒有鑰匙不算，那是 VaultError。 */
export class BrokenBatch extends Error {}
function openRow(row: string): string {
  try { return openText("import", row); } catch (err) { throw err instanceof VaultError ? err : new BrokenBatch((err as Error).message); }
}

/** head：第一行的說明。total：後面有幾則。rows()：用到才解開。 */
export function readBatch(id: string, removed: boolean): { head: string; total: number; rows(): string[] } {
  const [head, ...rows] = linesOf(readFileSync(batchFile(id, removed)));
  return { head: openRow(head ?? ""), total: rows.length, rows: () => rows.map(openRow) };
}

/** 只讀第一行的說明。 */
export function readBatchHead(id: string, removed: boolean): string {
  const fd = openSync(batchFile(id, removed), "r");
  try {
    const parts: Buffer[] = [];
    for (let end = -1; end < 0;) {
      const part = Buffer.alloc(1 << 16);
      const n = readSync(fd, part);
      end = n ? part.subarray(0, n).indexOf(0x0a) : 0;
      parts.push(part.subarray(0, end < 0 ? n : end));
    }
    return openRow(Buffer.concat(parts).toString("utf8"));
  } finally {
    closeSync(fd);
  }
}

/**
 * 寫一批。先寫暫存檔、強制寫進硬碟、讀回來核對，最後一次換名 —— 中間斷掉等於沒寫過。
 * 分段寫，幾十萬則的時候 daemon 還收得到新訊息。removed：直接寫成撤回的，不先出現在看得到的位置。
 */
export async function writeBatch(id: string, rows: Iterable<string>, removed = false): Promise<void> {
  requireVault();
  mkdirSync(removed ? REMOVED_DIR : IMPORTS_DIR, { recursive: true });
  const tmp = batchFile(id, removed) + ".tmp";
  try {
    const hash = createHash("sha256");
    const back = createHash("sha256");
    const fh = await open(tmp, "w+", 0o600);
    try {
      let part: string[] = [];
      const flush = async () => {
        const data = Buffer.from(part.join(""));
        part = [];
        hash.update(data);
        await fh.appendFile(data);
      };
      for (const row of rows) if (part.push(seal("import", row) + "\n") >= 5_000) await flush();
      await flush();
      await fh.sync();
      const buf = Buffer.alloc(1 << 20);
      for (let at = 0, n; (n = (await fh.read(buf, 0, buf.length, at)).bytesRead) > 0; at += n) back.update(buf.subarray(0, n));
    } finally {
      await fh.close();
    }
    if (hash.digest("hex") !== back.digest("hex")) throw new Error("寫進去的跟讀回來的不一樣");
    replaceFile(tmp, batchFile(id, removed));
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** 撤回，或放回來。 */
export function moveBatch(id: string, removed: boolean): void {
  mkdirSync(REMOVED_DIR, { recursive: true });
  renameSync(batchFile(id, !removed), batchFile(id, removed));
}

/** 剛寫好、還沒交出去的一批，後面出錯時收回。 */
export const discardBatch = (id: string, removed = false): void => rmSync(batchFile(id, removed), { force: true });

/**
 * 真的刪掉。只刪已經撤回的。開啟加密前留的明文備份也一起刪（在撤回前的位置也找），使用者要的就是這一批不見。
 * 備份先刪：中途失敗時正式檔還在，這一批照樣列得出來，可以再刪一次。
 */
export function deleteBatch(id: string): void {
  const backup = new RegExp(String.raw`^${id}\.jsonl\.plain-backup(?:-\d{13})?$`);
  for (const dir of [IMPORTS_DIR, REMOVED_DIR]) for (const n of namesIn(dir)) if (backup.test(n)) rmSync(join(dir, n));
  rmSync(batchFile(id, true));
}

/** 列出資料夾裡的檔名，資料夾不存在就是沒有。 */
function namesIn(dir: string): string[] {
  try { return readdirSync(dir); } catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") return []; throw err; }
}

/** 寫一批（或開啟加密時留明文備份）寫到一半留下的暫存檔。只認自己取的名字。 */
const BATCH_TMP = /^[0-9a-z]+\.jsonl(?:\.plain-backup(?:-\d{13})?)?\.tmp$/;

/** 匯入資料夾裡上次寫到一半的暫存檔。 */
export const batchLeftovers = (): string[] =>
  [IMPORTS_DIR, REMOVED_DIR].flatMap((dir) => { try { return namesIn(dir).filter((n) => BATCH_TMP.test(n)).map((n) => join(dir, n)); } catch { return []; } });

/** 清掉上次寫到一半的暫存檔。只有 daemon 啟動時能叫。 */
export function cleanBatches(): void {
  for (const f of batchLeftovers()) try { rmSync(f, { force: true }); } catch { /* 正被占用，下次再清 */ }
}
