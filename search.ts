// 搜尋與匯出存檔。純函式，只吃 readArchive() 給的內容 —— daemon 與「daemon 沒開時的 CLI」共用。
import { addVersion } from "./archive.js";
import type { Msg } from "./line.js";

/** 加密過的行（enil1.…）這一版還讀不懂。要講出來，不能當成壞掉的行跳過，變成「找不到」。 */
function refuseEncrypted(line: string): void {
  if (/^enil\d+\./.test(line)) throw new Error("部分存檔已加密，請更新 enil");
}

export interface Found {
  /** 符合的總數，可能比 messages 多 */
  total: number;
  /** 找過幾則（有文字的） */
  searched: number;
  /** 新到舊，最多 limit 則 */
  messages: Msg[];
}

// 搜尋時每按一個鍵就問一次，不能每次都整份 JSON.parse。存檔只會往後加，記到讀到第幾行，下次接著讀；
// 存檔整份重讀過的話 lines 會是另一個陣列，就重來。
// ponytail: 等於多留一份解析過的存檔在記憶體。大到有感再建索引。
let parsed: { lines: readonly string[]; read: number; byId: Map<string, Msg> } | undefined;
/** 存檔裡每則的最後版本。 */
export function latest(lines: readonly string[]): Iterable<Msg> {
  if (parsed?.lines !== lines) parsed = { lines, read: 0, byId: new Map() };
  for (; parsed.read < lines.length; parsed.read++) {
    refuseEncrypted(lines[parsed.read]);
    try { addVersion(parsed.byId, JSON.parse(lines[parsed.read])); } catch { /* 壞掉的一行 */ }
  }
  return parsed.byId.values();
}

/** 空白分開的每個詞都要出現，不分大小寫，發話者名字也算。FLEX 找的是 flexText，其次 altText。 */
export function searchArchive(lines: readonly string[], query: string, chat?: string, limit = 80): Found {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  let searched = 0;
  const hits: Msg[] = [];
  for (const m of latest(lines)) {
    const text = m.text || m.flexText || m.altText;
    if (!text || (chat && m.chat !== chat)) continue;
    searched++;
    const hay = `${text} ${m.fromName ?? ""}`.toLowerCase();
    if (terms.length && terms.every((t) => hay.includes(t))) hits.push(m);
  }
  hits.sort((a, b) => b.time - a.time);
  return { total: hits.length, searched, messages: hits.slice(0, limit) };
}

/**
 * 存檔原本的每一行。since 是毫秒：從第一則不早於它的那行開始，後面全給，不逐行比時間 ——
 * 編輯與補抓的訊息時間比較舊、寫得比較晚，逐行比的話斷線期間的這些就補不到。
 * 所以會重送收過的行，也會有比 since 舊的，由接的人處理（見 SKILL.md）。
 */
export function archiveFrom(lines: readonly string[], chat?: string, since?: number): readonly string[] {
  lines.forEach(refuseEncrypted);
  const msg = (l: string): Partial<Msg> => { try { return JSON.parse(l) ?? {}; } catch { return {}; } };
  let out = lines;
  if (since !== undefined) {
    const start = lines.findIndex((l) => (msg(l).time ?? -1) >= since);
    out = start < 0 ? [] : lines.slice(start);
  }
  return chat ? out.filter((l) => l.includes(chat) && msg(l).chat === chat) : out;
}
