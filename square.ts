// 社群（OpenChat）的聊天室清單與翻頁。純函式，只吃存檔與 line.ts 給的內容，不碰 LINE。
import type { Msg, SquareInfo } from "./line.js";
import { latest } from "./search.js";

export interface SquareChat extends SquareInfo {
  type: "SQUARE";
  /** 最後一則。有存檔才有 */
  last?: Msg;
}

/** 聊天室（m 開頭），最近有訊息的在前，沒有存檔的在最後。live：這次啟動後從 LINE 知道的。 */
export function squareChats(lines: readonly string[], live: SquareInfo[]): SquareChat[] {
  const chats = new Map<string, SquareChat>();
  const named = new Map<string, number>();
  for (const m of latest(lines)) {
    if (!m.chat?.startsWith("m")) continue;
    let c = chats.get(m.chat);
    if (!c) chats.set(m.chat, c = { mid: m.chat, type: "SQUARE", name: "" });
    if (!(c.last && c.last.time > m.time)) c.last = m;
    // 改過名的話，用最後一則記的
    if (m.chatName && m.time >= (named.get(m.chat) ?? 0)) { c.name = m.chatName; named.set(m.chat, m.time); }
  }
  for (const s of live) {
    if (!s.mid.startsWith("m")) continue;
    const c = chats.get(s.mid);
    chats.set(s.mid, { ...c, ...s, type: "SQUARE", name: s.name || c?.name || "" });
  }
  return [...chats.values()]
    .map((c) => ({ ...c, name: c.name || `社群聊天室 ${c.mid.slice(-4)}` }))
    .sort((a, b) => (b.last?.time ?? 0) - (a.last?.time ?? 0));
}

/**
 * 某個聊天室 before 之前的 count 則，舊到新，不含 before 那則；沒有更舊的是空的，找不到 before 就丟錯。recent：LINE 給過、還在記憶體的，存檔沒有的才用得到。
 * downloadable：媒體還拿不拿得到；拿不到的標 archived，意思同 history。
 */
export function squarePage(
  lines: readonly string[], recent: Msg[], chat: string, count: number, before: string | undefined, downloadable: (id: string) => boolean,
): Msg[] {
  const byId = new Map<string, Msg>();
  const names = new Map<string, string>();
  for (const m of latest(lines)) {
    if (m.chat !== chat) continue;
    byId.set(m.id, m);
    if (m.from && !m.from.startsWith(m.fromName)) names.set(m.from, m.fromName); // 不知道名字時 fromName 是代號的開頭
  }
  for (const m of recent) if (!byId.has(m.id)) byId.set(m.id, { ...m, fromName: names.get(m.from) ?? m.fromName });
  // 同一毫秒的要有固定的先後，翻頁才不會漏掉或重複
  const all = [...byId.values()].sort((a, b) => a.time - b.time || a.id.length - b.id.length || (a.id < b.id ? -1 : 1));
  const end = before === undefined ? all.length : all.findIndex((m) => m.id === before);
  if (end < 0) throw new Error("翻頁起點已失效，請重新整理");
  return all.slice(Math.max(0, end - count), end)
    .map((m) => downloadable(m.id) ? m : { ...m, archived: true });
}
