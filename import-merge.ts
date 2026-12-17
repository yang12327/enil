// 匯入的訊息跟存檔合在一起看。純函式，不碰檔案也不碰 LINE。
//
// txt 沒有訊息編號、時間只到分鐘，所以比的是次數：同一分鐘、同一個人、內容一樣的，檔案有 3 則、
// 已經有 1 則，就只多看到 2 則。檔案一律整份存，重複的在這裡才藏起來 —— 撤回一批，另一批重疊的會自己補上。
import { addVersion } from "./archive.js";
import type { Msg } from "./line.js";

/** 一批匯入的訊息，照檔案的順序。 */
export interface Batch { id: string; rows: Msg[] }

const MINUTE = 60_000;
const minuteOf = (time: number) => Math.floor(time / MINUTE);

/** 固定的先後：同一毫秒的也要排得出來，翻頁才不會漏或重複。 */
export const byPlace = (a: Msg, b: Msg) => a.time - b.time || a.id.length - b.id.length || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

const textKey = (s: string) => `text:${s.replace(/\r\n/g, "\n").trim()}`;
const lengthKey = (ms?: number) => ms ? `call:${Math.floor(ms / MINUTE)}:${Math.floor(ms / 1000) % 60}` : "call:";

/** LINE 給的訊息，txt 裡可能寫成什麼。各語言、各版本的寫法先變成一樣。 */
function keysOfReal(m: Msg): string[] {
  switch (m.contentType) {
    case "IMAGE": return ["photo"];
    case "VIDEO": return ["video"];
    case "STICKER": return ["sticker"];
    case "AUDIO": return ["voice"];
    case "LOCATION": return ["location"];
    case "FILE": return [`file:${m.fileName ?? ""}`];
    case "CALL": return [lengthKey(m.duration)];
  }
  return [m.text, m.altText].filter(Boolean).map((t) => textKey(t!));
}

function keysOfRow(m: Msg): string[] {
  const asText = textKey(m.text); // 真的有人打「[照片]」三個字
  switch (m.kind) {
    case "photo": case "video": case "sticker": case "voice": case "location": return [m.kind, asText];
    case "file": return [`file:${m.text.replace(/^\[[^\]]*\]\s*/, "").trim()}`, asText];
    case "call": {
      const [s, min, h] = (/\d+(?::\d{2}){1,2}/.exec(m.text)?.[0] ?? "").split(":").reverse().map(Number);
      return [s === undefined || min === undefined ? "call:" : `call:${(h ?? 0) * 60 + min}:${s}`];
    }
    case "unsent": return ["unsent"];
  }
  return [asText];
}

/** 已經看得到的一則，等著跟檔案裡的對上。older：編輯之前的內容。 */
interface Seen { msg: Msg; keys: string[]; older: string[]; imported: boolean }

/** 沒有 mid 的發話者，from 是這個開頭加名字。 */
export const NO_MID = "imp-";
/** 兩邊都知道是誰就比 mid，不然比名字。系統訊息沒有名字，只比內容。 */
const sameSender = (row: Msg, m: Msg) => !row.fromName || !m.fromName
  || (row.from.startsWith(NO_MID) || m.from.startsWith(NO_MID) ? row.fromName === m.fromName : row.from === m.from);

/**
 * 一批在這一分鐘裡的訊息，哪些還沒有。對上的拿那則的真實時間當定位點，其餘排在前後之間（直接改 time）。
 * 從最後面開始對：已經有的通常是比較新的那幾則。
 */
function unseen(rows: Msg[], seen: Seen[], start: number): Msg[] {
  const free = new Map<string, Seen[]>();
  const used = new Set<Seen>();
  const at = new Map<Msg, number>();
  const match = (keys: (s: Seen) => string[]) => {
    free.clear();
    for (const s of seen) if (!used.has(s)) for (const k of keys(s)) free.set(k, [...(free.get(k) ?? []), s]);
    for (const row of rows.toReversed()) {
      if (at.has(row)) continue;
      const hit = keysOfRow(row).map((k) => free.get(k)?.findLast((s) => !used.has(s) && sameSender(row, s.msg))).find(Boolean);
      if (hit) { used.add(hit); at.set(row, hit.msg.time); }
    }
  };
  if (seen.length) {
    match((s) => s.keys);
    match((s) => s.older); // 編輯前就匯出的檔案
  }
  const left: Msg[] = [];
  let lo = start;
  for (let i = 0; i < rows.length;) {
    const time = at.get(rows[i]);
    if (time !== undefined) { lo = Math.max(lo, time); i++; continue; }
    let j = i;
    while (j < rows.length && !at.has(rows[j])) j++;
    const hi = Math.max(lo, j < rows.length ? at.get(rows[j])! : start + MINUTE);
    for (let k = i; k < j; k++) {
      rows[k].time = Math.floor(lo + (hi - lo) * (k - i + 1) / (j - i + 1));
      left.push(rows[k]);
    }
    i = j;
  }
  return left;
}

/** 一個有匯入訊息的聊天室。新訊息進來只重算那一分鐘。 */
export class ChatView {
  #real = new Map<string, Msg>();
  #older = new Map<string, string[]>();
  #minutes = new Map<number, { real: Set<string>; rows: Map<string, Msg[]>; left: Msg[]; dirty: boolean }>();
  #list?: Msg[];
  #lines?: readonly string[];
  #read = 0;
  /** 存檔沒有、翻頁時 LINE 給過的。 */
  readonly served: Map<string, Msg>;

  constructor(readonly chat: string, batches: Batch[], served = new Map<string, Msg>()) {
    this.served = served;
    for (const b of batches) for (const row of b.rows) {
      const { rows } = this.#minute(row.time);
      const mine = rows.get(b.id);
      if (mine) mine.push(row); else rows.set(b.id, [row]);
    }
  }

  #minute(time: number) {
    const key = minuteOf(time);
    let at = this.#minutes.get(key);
    if (!at) this.#minutes.set(key, at = { real: new Set(), rows: new Map(), left: [], dirty: true });
    at.dirty = true;
    this.#list = undefined;
    return at;
  }

  #add(m: Msg): void {
    const had = this.#real.get(m.id);
    if (had) this.#older.set(m.id, [...(this.#older.get(m.id) ?? []), ...keysOfReal(had)]);
    addVersion(this.#real, m);
    this.#minute(this.#real.get(m.id)!.time).real.add(m.id);
  }

  /** LINE 當下給的。存檔沒有的記下來，不然匯入的那份會重複出現。 */
  serve(msgs: Msg[]): void {
    for (const m of msgs) if (!this.#real.has(m.id)) { this.served.set(m.id, m); this.#add(m); }
  }

  /** 讀進存檔新增的部分。 */
  sync(lines: readonly string[]): this {
    if (this.#lines !== lines) {
      for (const m of this.#real.values()) this.#minute(m.time).real.clear();
      this.#real.clear();
      this.#older.clear();
      this.#lines = lines;
      this.#read = 0;
    }
    const fresh = this.#read === 0;
    for (; this.#read < lines.length; this.#read++) {
      const l = lines[this.#read];
      if (!l.includes(this.chat)) continue; // 先粗篩，省掉大部分 JSON.parse
      try {
        const m = JSON.parse(l) as Msg;
        if (m.chat === this.chat) this.#add(m);
      } catch { /* 壞掉的一行 */ }
    }
    if (fresh) this.serve([...this.served.values()]);
    return this;
  }

  /** 重算有變的分鐘。一次算不完這麼多的話，分段呼叫。回傳還有沒有剩。 */
  settle(max = Infinity): boolean {
    for (const [key, at] of this.#minutes) {
      if (!at.dirty) continue;
      if (max-- <= 0) return true;
      at.dirty = false;
      const seen: Seen[] = at.rows.size ? [...at.real].map((id) => {
        const msg = this.#real.get(id)!;
        return { msg, keys: keysOfReal(msg), older: this.#older.get(id) ?? [], imported: false };
      }) : [];
      at.left = [];
      for (const rows of at.rows.values()) { // 先匯入的先算，後面的批次要跟它比
        const left = unseen(rows, seen, key * MINUTE);
        at.left.push(...left);
        for (const msg of left) seen.push({ msg, keys: keysOfRow(msg), older: [], imported: true });
      }
    }
    return false;
  }

  /** 存檔的、LINE 給過的、匯入的，合在一起，舊到新。回傳的是快取本身，不能改。 */
  list(): readonly Msg[] {
    this.settle();
    return this.#list ??= [...this.#real.values(), ...[...this.#minutes.values()].flatMap((at) => at.left)].sort(byPlace);
  }

  /** LINE 給的訊息，供比對時區用。 */
  real(): Iterable<Msg> { return this.#real.values(); }
}

/**
 * 匯入的時間是不是整批差了整數小時：內容一樣的訊息，比它們差幾小時。看不出來回 0。
 * 至少 3 則而且比「沒有差」的多，才算數。
 */
export function hoursOff(rows: Msg[], real: Iterable<Msg>): number {
  const times = new Map<string, number[]>();
  for (const m of real) for (const k of keysOfReal(m)) {
    const at = times.get(k);
    if (!at) times.set(k, [minuteOf(m.time)]);
    else if (at.length < 20) at.push(minuteOf(m.time)); // 到處都有的短句比不出什麼
  }
  const count = new Map<number, number>();
  for (const row of rows) {
    if (row.kind) continue;
    for (const t of times.get(keysOfRow(row)[0]) ?? []) {
      const diff = t - minuteOf(row.time);
      if (diff % 60 === 0 && Math.abs(diff) <= 26 * 60) count.set(diff / 60, (count.get(diff / 60) ?? 0) + 1);
    }
  }
  const [hours, n] = [...count].sort((a, b) => b[1] - a[1])[0] ?? [0, 0];
  return n >= 3 && n > (count.get(0) ?? 0) ? hours : 0;
}

/**
 * 往前翻的一頁：LINE 給的，加上存檔補的更舊的，與落在這段期間的匯入訊息。舊到新，含 before 那則。
 * all：這個聊天室全部的訊息，舊到新。server 給滿 count 則時不補更舊的，但匯入的可能讓它多於 count。
 * beforeTime：before 不在 all 裡時，它的時間。
 */
export function historyPage(all: readonly Msg[], server: Msg[], count: number, before?: string, beforeTime?: number): Msg[] {
  const given = new Set(server.map((m) => m.id));
  const old = (ms: readonly Msg[]): Msg[] => ms.filter((m) => !given.has(m.id)).map((m) => ({ ...m, archived: true }));
  const last = (ms: Msg[], n: number) => n > 0 ? ms.slice(-n) : [];
  if (!server.length) {
    if (before === undefined) return last(old(all), count);
    const i = all.findIndex((m) => m.id === before);
    if (i >= 0) return last(old(all.slice(0, i + 1)), count);
    return beforeTime === undefined ? [] : last(old(all.filter((m) => m.time <= beforeTime)), count);
  }
  const older = old(all.filter((m) => byPlace(m, server[0]) < 0));
  const until = before === undefined ? undefined : server.at(-1)!;
  const page = [...server];
  for (const m of old(all.filter((m) => m.imported && byPlace(m, server[0]) > 0 && (!until || byPlace(m, until) < 0)))) {
    page.splice(page.findLastIndex((x) => byPlace(x, m) < 0) + 1, 0, m); // LINE 給的先後不動
  }
  return [...last(older, count - server.length), ...page];
}
