// archive.jsonl 的讀與寫：LINE 對次要裝置只留約兩週，更早的只剩我們自己存的這份（見 CLAUDE.md）。
// 整份留在記憶體，只有 daemon 會寫，所以讀寫都要走這裡 —— 別處直接寫檔，快取就得整份重讀。
import { appendFileSync, closeSync, fstatSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { ARCHIVE_FILE } from "./paths.js";
import type { Msg } from "./line.js";

/**
 * 某聊天室時間 ≤ edge 的最新 count 則，舊到新，不含 skip 裡的 id。補上 archived: true ——
 * 那是存檔當下的快照：沒有後來的已讀數、表情、收回，也不能 download（daemon 沒有它的原始資料）。
 *
 * 同一個 id 可能有好幾筆（重連重寫、編輯後的新版）：內容用最後一筆，但解不開的不蓋掉解得開的。
 * 時間用第一筆 —— 編輯不該讓訊息換位置，不然往前翻頁會漏掉或重複。
 */
export function olderFrom(lines: readonly string[], chat: string, edge: number, count: number, skip: Set<string>): (Msg & { archived: true })[] {
  const byId = new Map<string, Msg>();
  for (const l of lines) {
    if (!l.includes(chat)) continue; // 先粗篩，省掉大部分 JSON.parse
    try {
      const m = JSON.parse(l) as Msg;
      if (m.chat !== chat || skip.has(m.id)) continue;
      const first = byId.get(m.id);
      if (!first) byId.set(m.id, m);
      else if (!m.decryptFailed || first.decryptFailed) byId.set(m.id, { ...m, time: first.time });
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

/** 上次讀到的內容，與當時檔案的樣子。 */
let cache: { lines: string[]; stamp: string } | undefined;

/** 檔案的樣子（哪個檔、多大、何時改過），沒有檔案就 undefined。有人在外面改過、或上次只寫進一半，都會不一樣。 */
function stampOf(): string | undefined {
  const st = statSync(ARCHIVE_FILE, { throwIfNoEntry: false });
  return st && `${st.ino}:${st.size}:${st.mtimeMs}`;
}

/**
 * 整份存檔，一行一個元素。檔案跟記憶體裡的一致就不重讀。回傳的是快取本身，不能改。
 * ponytail: 每次仍整份掃過。大到有感再按聊天室建索引。
 */
export function archiveLines(): readonly string[] {
  try {
    const stamp = stampOf();
    if (!stamp) return []; // 還沒有存檔
    if (cache?.stamp !== stamp) {
      const lines = readFileSync(ARCHIVE_FILE, "utf8").split("\n");
      if (lines.at(-1) === "") lines.pop(); // 檔尾的換行，不是一行
      cache = { lines, stamp };
    }
    return cache.lines;
  } catch (err) {
    console.warn("讀不到存檔：", (err as Error)?.message ?? err);
    return [];
  }
}

/** 存一則，同時加進記憶體。寫不進去就丟錯，記憶體不會多出硬碟沒有的東西。 */
export function appendArchive(m: Msg): void {
  const line = JSON.stringify(m);
  const inSync = cache && cache.stamp === stampOf() ? cache : undefined;
  const fd = openSync(ARCHIVE_FILE, "a+", 0o600); // 訊息內文是隱私，建檔就 0600
  try {
    // 上次寫到一半就斷電的話，檔尾是沒有換行的半行。直接接上去，這一則會跟它黏成一行壞掉。
    const { size } = fstatSync(fd);
    const last = Buffer.alloc(1);
    const torn = size > 0 && readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a;
    appendFileSync(fd, (torn ? "\n" : "") + line + "\n");
  } finally {
    closeSync(fd);
  }
  const stamp = stampOf();
  if (inSync && stamp) {
    inSync.lines.push(line);
    inSync.stamp = stamp;
  }
}
