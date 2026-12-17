// 匯入的訊息跟存檔合在一起看。純函式，不碰檔案也不碰 LINE。
//
// txt 沒有訊息編號、時間只到分鐘，所以比的是次數：同一分鐘、同一個人、內容一樣的，檔案有 3 則、
// 已經有 1 則，就只多看到 2 則。檔案一律整份存，重複的在這裡才藏起來 —— 撤回一批，另一批重疊的會自己補上。
import { addVersion, byPlace } from "./archive.js";
import type { Msg } from "./line.js";

/** 一批匯入的訊息，照檔案的順序。 */
export interface Batch { id: string; rows: Msg[] }

const MINUTE = 60_000;
const minuteOf = (time: number) => Math.floor(time / MINUTE);

const textKey = (s: string) => `text:${s.replace(/\r\n/g, "\n").trim()}`;
/** 沒講到話的通話：怎麼結束的，各是一種。 */
const ENDED: [string, RegExp][] = [
  ["call:missed", /未接來電|missed call|不在着信/i], ["call:no-answer", /無人接聽|no answer|応答なし/i], ["call:canceled", /取消|cancel/i],
];
const UNSENT = /^(.*?)\s*が?(?:已收回訊息|unsent a message|メッセージの送信を取り消しました)[。.]?$/i;

/** LINE 給的訊息，txt 裡可能寫成什麼。各語言、各版本的寫法先變成一樣。 */
function keysOfReal(m: Msg): string[] {
  switch (m.contentType) {
    case "IMAGE": return ["photo"];
    case "VIDEO": return ["video"];
    case "STICKER": return ["sticker"];
    case "AUDIO": return ["voice"];
    case "LOCATION": return ["location"];
    case "FILE": return [`file:${m.fileName ?? ""}`];
    case "CALL": return m.duration // 沒講到話的，LINE 給的資料看不出是怎麼結束的
      ? [`call:${Math.floor(m.duration / MINUTE)}:${Math.floor(m.duration / 1000) % 60}`] : ENDED.map(([key]) => key);
  }
  return [m.text, m.altText].filter(Boolean).map((t) => textKey(t!));
}

/** 檔案裡的一則，比對用得到的欄位。 */
type Line = Pick<Msg, "time" | "fromName" | "text" | "kind">;

function keysOfRow(m: Line): string[] {
  const asText = textKey(m.text); // 真的有人打「[照片]」三個字
  switch (m.kind) {
    case "photo": case "video": case "sticker": case "voice": case "location": return [m.kind, asText];
    case "file": return [`file:${m.text.replace(/^\[[^\]]*\]\s*/, "").trim()}`, asText];
    case "call": {
      const [s, min, h] = (/\d+(?::\d{2}){1,2}/.exec(m.text)?.[0] ?? "").split(":").reverse().map(Number);
      return [s === undefined || min === undefined ? ENDED.find(([, re]) => re.test(m.text))?.[0] ?? asText : `call:${(h ?? 0) * 60 + min}:${s}`];
    }
    // 發話者欄是空的時候，是誰收回的寫在內容裡
    case "unsent": return m.fromName ? ["unsent", `unsent:${m.fromName}`] : [`unsent:${UNSENT.exec(m.text.trim())?.[1] ?? m.text}`];
    case "system": return [`system:${asText}`]; // 跟有人打了一樣的字不是同一則
  }
  return [asText];
}

/** 已經看得到的一則，等著跟檔案裡的對上。older：編輯之前的內容。 */
interface Seen { msg: Msg; keys: string[]; older: string[] }

/** 沒有 mid 的發話者，from 是這個開頭加名字。 */
export const NO_MID = "imp-";
/** 兩邊都知道是誰就比 mid，不然比名字。通話與收回可能沒有名字，只比內容。 */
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
    for (const s of seen) if (!used.has(s)) for (const k of keys(s)) { const same = free.get(k); if (same) same.push(s); else free.set(k, [s]); }
    for (const row of rows.toReversed()) {
      if (at.has(row)) continue;
      for (const k of keysOfRow(row)) {
        const same = free.get(k);
        const i = same?.findLastIndex((s) => !used.has(s) && sameSender(row, s.msg)) ?? -1;
        if (i < 0) continue;
        const [hit] = same!.splice(i, 1);
        used.add(hit);
        at.set(row, hit.msg.time);
        if (hit.msg.contentType === "CALL") hit.keys = [k]; // 一通只有一種結果，後面的批次不能再拿它抵別種
        break;
      }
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
  /** 有匯入訊息的每一分鐘。real：LINE 給的有哪些。left：匯入的、存檔還沒有的。shown：再扣掉 LINE 給過但沒存檔的，沒有這種就不留。 */
  #minutes = new Map<number, { batches: Batch[]; real?: Set<string>; left?: Msg[]; shown?: Msg[]; dirty: boolean }>();
  #list?: Msg[];
  #lines?: readonly string[];
  #read = 0;
  /** 存檔是編輯前的、翻頁時 LINE 給了編輯後的：只在聊天室畫面那份拿來比對，搜尋不看。 */
  #newer = new Map<string, Msg>();
  /** 存檔沒有、翻頁時 LINE 給過的。 */
  readonly served: Map<string, Msg>;

  constructor(readonly chat: string, batches: Batch[], served = new Map<string, Msg>()) {
    this.served = served;
    for (const b of batches) for (const row of b.rows) {
      const key = minuteOf(row.time);
      let at = this.#minutes.get(key);
      if (!at) this.#minutes.set(key, at = { batches: [], dirty: true });
      const mine = at.batches.at(-1);
      if (mine?.id === b.id) mine.rows.push(row); else at.batches.push({ id: b.id, rows: [row] });
    }
  }

  #add(m: Msg): void {
    const had = this.#real.get(m.id);
    if (had) this.#older.set(m.id, [...(this.#older.get(m.id) ?? []), ...keysOfReal(had)]);
    addVersion(this.#real, m);
    this.#list = undefined;
    const at = this.#minutes.get(minuteOf(this.#real.get(m.id)!.time));
    if (at) { (at.real ??= new Set()).add(m.id); at.dirty = true; }
  }

  /** LINE 給過的那份不要了，接下來以存檔的為準。回傳 LINE 給的那份。 */
  #unserve(id: string): Msg | undefined {
    const live = this.#real.get(id);
    if (!this.served.delete(id) || !live) return;
    const at = this.#minutes.get(minuteOf(this.#real.get(id)!.time));
    if (at) { at.real?.delete(id); at.dirty = true; }
    this.#real.delete(id);
    this.#older.delete(id);
    return live;
  }

  /** 同一則，LINE 給的跟存檔的內容不一樣。 */
  #edited(m: Msg): void {
    const had = this.#real.get(m.id)!;
    if (keysOfReal(m).join() === keysOfReal(had).join()) return;
    this.#newer.set(m.id, m);
    const at = this.#minutes.get(minuteOf(had.time));
    if (at) at.dirty = true;
  }

  /** LINE 當下給的。存檔沒有的記下來，不然匯入的那份會重複出現。 */
  serve(msgs: Msg[]): void {
    for (const m of msgs) {
      if (!this.#real.has(m.id)) { this.served.set(m.id, m); this.#add(m); }
      else if (!this.served.has(m.id)) this.#edited(m);
    }
  }

  /** 讀進存檔新增的部分。 */
  sync(lines: readonly string[]): this {
    if (this.#lines !== lines) {
      for (const at of this.#minutes.values()) if (at.real) { at.real = undefined; at.dirty = true; }
      this.#list = undefined;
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
        if (m.chat !== this.chat) continue;
        const live = this.#unserve(m.id);
        this.#add(m);
        if (live) this.#edited(live);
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
      const real = [...at.real ?? []].map((id) => this.#real.get(id)!).sort(byPlace); // 跟收到的先後無關
      const stored = real.filter((m) => !this.served.has(m.id));
      at.left = this.#merge(at.batches, stored, key * MINUTE);
      // 搜尋只看存檔，所以分開算；這裡定位會改時間，要用另一份。存檔的排後面，先拿來對
      at.shown = stored.length === real.length && !stored.some((m) => this.#newer.has(m.id)) ? undefined
        : this.#merge(at.batches.map((b) => ({ ...b, rows: b.rows.map((m) => ({ ...m })) })), [...real.filter((m) => this.served.has(m.id)), ...stored], key * MINUTE, this.#newer);
    }
    return false;
  }

  /** 這一分鐘匯入的，扣掉 real 已經有的。 */
  #merge(batches: Batch[], real: Msg[], start: number, newer?: Map<string, Msg>): Msg[] {
    const seen = real.map((msg): Seen => {
      const live = newer?.get(msg.id); // 編輯後的也算同一則，只占一個名額
      return { msg, keys: keysOfReal(msg), older: [...this.#older.get(msg.id) ?? [], ...live ? keysOfReal(live) : []] };
    });
    let all: Msg[] | undefined;
    for (const { rows } of batches) { // 先匯入的先算，後面的批次要跟它比
      const some = unseen(rows, seen, start);
      const left = some.length === rows.length ? rows : some; // 多半整分鐘都留著，不多留一個陣列
      all = all ? all.concat(left) : left;
      if (batches.length > 1) for (const msg of left) seen.push({ msg, keys: keysOfRow(msg), older: [] });
    }
    return all!;
  }

  /** 存檔的、LINE 給過的、匯入的，合在一起，舊到新。回傳的是快取本身，不能改。 */
  list(): readonly Msg[] {
    this.settle();
    return this.#list ??= [...this.#real.values(), ...[...this.#minutes.values()].flatMap((at) => at.shown ?? at.left ?? [])].sort(byPlace);
  }

  /** 只有存檔的和匯入的，沒有順序。跟翻頁時 LINE 給過什麼無關。 */
  *saved(): Generator<Msg> {
    this.settle();
    for (const m of this.#real.values()) if (!this.served.has(m.id)) yield m;
    for (const at of this.#minutes.values()) yield* at.left ?? [];
  }

  /** LINE 給的訊息，供比對時區用。 */
  real(): Iterable<Msg> { return this.#real.values(); }
}

/**
 * 匯入的時間是不是整批差了整數小時：內容一樣的訊息，比它們差幾小時。看不出來回 0。
 * 至少 3 則而且比「沒有差」的多，才算數。rows 照時間排。
 */
export function hoursOff(rows: Line[], real: Iterable<Msg>): number {
  const times = new Map<string, number[]>();
  for (const m of real) for (const k of keysOfReal(m)) {
    const at = times.get(k), minute = minuteOf(m.time);
    if (!at) times.set(k, [minute]);
    else if (at.length < 20 && !at.includes(minute)) at.push(minute); // 到處都有的短句比不出什麼
  }
  const count = new Map<number, number>();
  const done = new Set<string>(); // 同一分鐘一樣的話只算一次，不然一則會對到好幾次
  let minute = 0;
  for (const row of rows) {
    if (row.kind) continue;
    const [key] = keysOfRow(row);
    if (minute !== (minute = minuteOf(row.time))) done.clear();
    if (done.has(key)) continue;
    done.add(key);
    for (const t of times.get(key) ?? []) {
      const diff = t - minuteOf(row.time);
      if (diff % 60 === 0 && Math.abs(diff) <= 26 * 60) count.set(diff / 60, (count.get(diff / 60) ?? 0) + 1);
    }
  }
  const [hours, n] = [...count].sort((a, b) => b[1] - a[1])[0] ?? [0, 0];
  return n >= 3 && n > (count.get(0) ?? 0) ? hours : 0;
}

/**
 * 往前翻的一頁，舊到新，含 before 那則：LINE 給的，加上 all 裡更舊的，與這段期間 LINE 沒給的。
 * all：這個聊天室存過與匯入的全部，舊到新。LINE 給滿 count 則時不補更舊的，但中間補的可能讓它多於 count。
 * beforeTime：before 不在 all 裡時，它的時間。哪裡都找不到就丟錯，不能當成翻到底。
 */
export function historyPage(all: readonly Msg[], server: Msg[], count: number, before?: string, beforeTime?: number): Msg[] {
  const archived = (ms: Msg[]) => ms.map((m) => ({ ...m, archived: true }));
  if (!server.length) {
    let end = all.length;
    if (before !== undefined) {
      end = all.findIndex((m) => m.id === before) + 1;
      if (!end && beforeTime === undefined) throw new Error("翻頁起點已失效，請重新整理");
      end ||= all.findLastIndex((m) => m.time <= beforeTime!) + 1;
    }
    return archived(all.slice(Math.max(0, end - count), end));
  }
  const given = new Set(server.map((m) => m.id));
  const first = server[0], last = server.at(-1)!;
  const from = all.findIndex((m) => byPlace(m, first) >= 0);
  const older = all.slice(0, from < 0 ? all.length : from).filter((m) => !given.has(m.id));
  const page = [...server];
  for (const m of archived(from < 0 ? [] : all.slice(from).filter((m) => !given.has(m.id) && (before === undefined || byPlace(m, last) < 0)))) {
    page.splice(page.findLastIndex((x) => byPlace(x, m) < 0) + 1, 0, m); // LINE 給的先後不動
  }
  return [...archived(older.slice(Math.max(0, older.length - Math.max(0, count - server.length)))), ...page];
}
