// 匯入官方 LINE 匯出的 txt：預覽、匯入、撤回、改對應，以及把匯入的跟存檔合在一起看。
// 讀 txt 在 line-txt.ts，去掉重複在 import-merge.ts，讀寫檔案在 archive.ts。
//
// 匯入的訊息不經過 onIncoming，所以不會提醒、不算未讀，也不影響補抓的起點。
import { createHash, randomBytes } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import { batchFiles, deleteBatch, moveBatch, readArchive, readBatch, writeBatch } from "./archive.js";
import { ChatView, hoursOff, NO_MID } from "./import-merge.js";
import type { Line, Msg } from "./line.js";
import { type LineTxtResult, parseLineTxt } from "./line-txt.js";
import { expandHome } from "./paths.js";
import { latest } from "./search.js";

const MAX_BYTES = 200 * 1024 * 1024;
const HOUR = 3600_000;
/** 幾十萬則的時候，每一大步之間讓 daemon 去收訊息。 */
const breathe = () => new Promise<void>((next) => setImmediate(next));

/** 一批的說明，檔案的第一行。誰是誰只寫在這裡，改對應不用動後面每一則。 */
interface Head {
  id: string;
  /** 匯入的時間 */
  at: number;
  /** 來源檔名與內容的雜湊 */
  file: string;
  hash: string;
  /** 對到的聊天室，或 imported- 開頭的「另外放」 */
  chat: string;
  chatName: string;
  /** 檔案裡哪個名字是自己。空的是都不是 */
  me: string;
  /** 檔案裡的名字 → mid，含自己。沒有的就照檔案裡的名字顯示 */
  people: Record<string, string>;
  /** 時間照哪個時區讀的，另外加了幾小時 */
  timezone: string;
  shiftHours: number;
  total: number;
  from: number;
  to: number;
  /** 讀不懂的行，原文照留 */
  unknown: LineTxtResult["unknown"];
}
/** 檔案裡的一則。 */
type Row = Pick<Msg, "time" | "fromName" | "text" | "kind">;

export interface ImportRequest {
  path: string;
  chat?: string;
  /** 找不到聊天室，另外放 */
  separate?: boolean;
  /** 檔案裡哪個名字是自己；空字串表示都不是 */
  me?: string;
  /** 檔案裡的名字 → mid；空字串表示不要對 */
  people?: Record<string, string>;
  /** 空格分隔的版本才需要：發話者的名字 */
  names?: string[];
  dateOrder?: "mdy" | "dmy";
  shiftHours?: number;
  /** 同一個檔匯入過，還是要再匯入 */
  again?: boolean;
}
type Account = Pick<Line, "me" | "chats" | "squareChats" | "members" | "nameOf">;

// ------------------------------------------------------------------ 已經匯入的

const SEPARATE = "imported-";
/** 「另外放」的聊天室：LINE 上沒有，只能看。 */
export const isImportedChat = (chat: unknown): boolean => typeof chat === "string" && chat.startsWith(SEPARATE);

interface Entry { id: string; removed: boolean; head?: Head; error?: string }
let known: Map<string, Entry> | undefined;
/** 有匯入訊息的聊天室，用到才建。 */
const views = new Map<string, ChatView>();

function read(id: string, removed: boolean): { head: Head; rows: string[] } {
  const [first, ...rows] = readBatch(id, removed);
  const head = JSON.parse(first ?? "") as Head;
  if (head.total !== rows.length) throw new Error(`應該有 ${head.total} 則，只有 ${rows.length} 則`);
  return { head, rows };
}

/** 有哪些批次，先匯入的在前。 */
function entries(): Entry[] {
  known ??= new Map(batchFiles().map(({ id, removed }): [string, Entry] => {
    try { return [id, { id, removed, head: read(id, removed).head }]; }
    catch (err) { return [id, { id, removed, error: (err as Error).message }]; }
  }));
  return [...known.values()].sort((a, b) => (a.head?.at ?? 0) - (b.head?.at ?? 0));
}

/** 名字可能剛好是 constructor 之類的，不能直接拿物件查。 */
const midIn = (people: Record<string, string>, name: string) => Object.hasOwn(people, name) ? people[name] : undefined;

const messagesOf = (head: Head, rows: Row[]): Msg[] => rows.map((r, i) => ({
  id: `${NO_MID}${head.id}-${i + 1}`,
  chat: head.chat,
  from: r.fromName && (midIn(head.people, r.fromName) ?? NO_MID + r.fromName),
  fromName: r.fromName,
  text: r.text,
  time: r.time,
  contentType: "NONE",
  decryptFailed: false,
  hasMedia: false,
  ...(isImportedChat(head.chat) && { chatName: head.chatName }),
  ...(r.kind && { kind: r.kind }),
  imported: head.id,
  timePrecision: "minute",
}));

/** 某聊天室已經匯入的，後面可以再加一批還沒寫進去的。 */
function viewWith(chat: string, extra?: { head: Head; rows: Row[] }): ChatView {
  const heads = entries().flatMap((e) => !e.removed && e.head?.chat === chat ? [e.head] : []);
  const batches = heads.map((head) => ({ id: head.id, rows: messagesOf(head, read(head.id, false).rows.map((l) => JSON.parse(l))) }));
  if (extra) batches.push({ id: extra.head.id, rows: messagesOf(extra.head, extra.rows) });
  return new ChatView(chat, batches, views.get(chat)?.served);
}

/** 某聊天室合在一起的樣子。沒有匯入過就是 undefined。 */
export function importedView(chat: string): ChatView | undefined {
  if (!entries().some((e) => !e.removed && e.head?.chat === chat)) return undefined;
  let v = views.get(chat);
  if (!v) views.set(chat, v = viewWith(chat));
  return v;
}

/** 存檔加上匯入的，去掉重複。有一批讀不了就丟錯，不能當成沒有。 */
export function* withImports(lines: readonly string[]): Generator<Msg> {
  const bad = entries().find((e) => !e.removed && e.error);
  if (bad) throw new Error(`匯入的 ${bad.id} 讀不了：${bad.error}`);
  const chats = new Set(entries().flatMap((e) => e.removed ? [] : [e.head!.chat]));
  for (const m of latest(lines)) if (!chats.has(m.chat)) yield m;
  for (const chat of chats) yield* importedView(chat)!.sync(lines).list();
}

/** 匯入的訊息，一則一行，格式跟存檔一樣。 */
export function importedLines(lines: readonly string[], chat?: string, since = -Infinity): string[] {
  const out: string[] = [];
  for (const m of withImports(lines)) if (m.imported && (!chat || m.chat === chat) && m.time >= since) out.push(JSON.stringify(m));
  return out;
}

/** 「另外放」的聊天室，最近有訊息的在前。 */
export function importedChats(): { mid: string; name: string; lastTime: number; readOnly: true }[] {
  return entries().flatMap(({ removed, head }) =>
    !removed && head && isImportedChat(head.chat) ? [{ mid: head.chat, name: head.chatName, lastTime: head.to, readOnly: true as const }] : [])
    .sort((a, b) => b.lastTime - a.lastTime);
}

/** 匯入紀錄，新的在前。 */
export const listImports = () => entries().reverse()
  .map(({ id, removed, head, error }) => ({ id, removed, ...head, ...(error && { error }) }));

// ------------------------------------------------------------------ 改動。一次只能做一件

let busy = false;
async function alone<T>(work: () => T | Promise<T>): Promise<T> {
  if (busy) throw new Error("正在處理另一個匯入，等它做完");
  busy = true;
  try { return await work(); } finally { busy = false; }
}

function entry(id: unknown, removed: boolean): Entry {
  entries();
  const e = known!.get(String(id));
  if (!e) throw new Error(`沒有這次匯入：${id}`);
  if (e.removed !== removed) throw new Error(removed ? "還沒撤回" : "已經撤回了，要先放回來");
  return e;
}

/** 撤回（removed）或放回來。 */
export const moveImport = (id: unknown, removed: boolean) => alone(() => {
  const e = entry(id, !removed);
  moveBatch(e.id, removed);
  e.removed = removed;
  if (e.head) views.delete(e.head.chat);
  return { id: e.id, removed };
});

/** 真的刪掉，只刪已經撤回的。 */
export const deleteImport = (id: unknown) => alone(() => {
  const e = entry(id, true);
  deleteBatch(e.id);
  known!.delete(e.id);
  return { id: e.id, deleted: true };
});

/** 改對到哪個聊天室、誰是誰。沒給的不變。 */
export const editImport = (line: Account, req: { import: string } & Pick<ImportRequest, "chat" | "separate" | "me" | "people">) => alone(async () => {
  const e = entry(req.import, false);
  if (!e.head) throw new Error(`這一批讀不了：${e.error}`);
  const { rows } = read(e.id, false);
  const speakers = new Set(rows.map((l) => (JSON.parse(l) as Row).fromName).filter(Boolean));
  const chat = req.separate ? SEPARATE + e.id : req.chat ?? e.head.chat;
  const me = req.me ?? e.head.me;
  const { [e.head.me]: _, ...before } = e.head.people;
  const head: Head = {
    ...e.head, chat, me,
    people: peopleOf(line, chat, me, speakers, await namesIn(line, await checkedChat(line, chat)), { ...before, ...req.people }).people,
  };
  await writeBatch(e.id, function* () { yield JSON.stringify(head); yield* rows; }());
  views.delete(e.head.chat);
  views.delete(chat);
  e.head = head;
  const { unknown: __, ...shown } = head;
  return shown;
});

// ------------------------------------------------------------------ 預覽與匯入

/** 聊天室裡的人：名字 → 有哪些 mid。成員加上存檔裡出現過的。 */
async function namesIn(line: Account, chat: string): Promise<Map<string, Set<string>>> {
  const names = new Map<string, Set<string>>();
  const add = (name: string, mid: string) => {
    if (mid !== line.me.mid && !mid.startsWith(name)) names.set(name, (names.get(name) ?? new Set()).add(mid)); // 不知道名字時是代號的開頭
  };
  if (chat.startsWith("u")) add(await line.nameOf(chat), chat);
  if (chat.startsWith("c")) for (const m of await line.members(chat)) add(m.name, m.mid);
  if (!isImportedChat(chat)) for (const m of latest(readArchive())) if (m.chat === chat && m.from && m.fromName) add(m.fromName, m.from);
  return names;
}

async function checkedChat(line: Account, chat: string): Promise<string> {
  if (isImportedChat(chat) || /^[ucrm]\w+$/.test(chat)) return chat;
  throw new Error(`不是聊天室的代號：${chat}`);
}

/** 檔案裡的每個名字是誰。同名的不猜，也回報出來。 */
function peopleOf(
  line: Account, chat: string, me: string, speakers: Set<string>, names: Map<string, Set<string>>, given: Record<string, string> = {},
): { people: Record<string, string>; sameName: string[] } {
  const strange = [me, ...Object.keys(given)].find((n) => n && !speakers.has(n));
  if (strange) throw new Error(`檔案裡沒有這個人：${strange}`);
  const people: Record<string, string> = {};
  const sameName: string[] = [];
  for (const name of speakers) {
    const mids = [...names.get(name) ?? []];
    if (mids.length > (name === me ? 0 : 1)) sameName.push(name);
    const mid = name === me ? (chat.startsWith("m") ? mids[0] : line.me.mid) // 在社群裡，自己的代號是另一個
      : midIn(given, name) ?? (mids.length === 1 ? mids[0] : undefined);
    if (mid) people[name] = mid;
  }
  return { people, sameName };
}

/** 檔頭的名字最像哪些聊天室。只有一個完全相同、裡面的人也對得上，才先選好。 */
async function findChat(line: Account, r: LineTxtResult, speakers: Set<string>) {
  const all = [
    ...(await line.chats(Number.MAX_SAFE_INTEGER)).map(({ mid, name, type, lastTime }) => ({ mid, name, type, lastTime })),
    ...line.squareChats().map(({ mid, name }) => ({ mid, name, type: "SQUARE" as const, lastTime: 0 })),
  ];
  const name = r.header?.chatName ?? "";
  // 群組就叫「與神同行」的話，檔頭看起來像是跟「神同行」的一對一
  const wanted = new Set(r.header?.direct ? [name, `與${name}`, `與 ${name}`, `与${name}`, `${name}と`] : [name]);
  const same = all.filter((c) => wanted.has(c.name));
  const like = all.filter((c) => !same.includes(c) && name && c.name && (c.name.includes(name) || name.includes(c.name)));
  let chosen: typeof all[number] | undefined;
  if (same.length === 1) {
    const inside = await namesIn(line, same[0].mid);
    if ([...speakers].some((s) => inside.has(s))) chosen = same[0];
  }
  return { chosen, candidates: [...same, ...like].slice(0, 10) };
}

/** 讀檔、對聊天室、算重複。什麼都不寫。 */
async function plan(line: Account, req: ImportRequest) {
  const path = expandHome(String(req.path ?? ""));
  const { size } = await stat(path);
  if (size > MAX_BYTES) throw new Error("檔案超過 200 MB");
  const bytes = await readFile(path);
  const hash = createHash("sha256").update(bytes).digest("hex");
  const already = entries().findLast((e) => e.head?.hash === hash);
  const id = Date.now().toString(36) + randomBytes(3).toString("hex");
  const shiftHours = req.shiftHours ?? 0;
  if (!Number.isInteger(shiftHours) || Math.abs(shiftHours) > 26) throw new Error("時差要是整數小時");

  const chatGiven = req.separate ? SEPARATE + id : req.chat === undefined ? undefined : await checkedChat(line, String(req.chat));
  let names = chatGiven ? await namesIn(line, chatGiven) : undefined;
  // 空格分隔的版本要先知道有誰，才切得開名字與內容
  const r = parseLineTxt(bytes, { dateOrder: req.dateOrder, names: [...req.names ?? [], ...names ? [line.me.displayName, ...names.keys()] : []] });
  await breathe();
  const count = new Map<string, number>();
  for (const m of r.messages) if (m.name) count.set(m.name, (count.get(m.name) ?? 0) + 1);
  const speakers = new Set(count.keys());

  /** 這種檔不能匯入。 */
  const refused = r.unsupported ? "還不支援泰文版的檔案"
    : r.needs ? undefined
    : !r.days.length || !r.messages.length ? "檔案裡找不到日期或訊息，不像 LINE 匯出的聊天記錄"
    : !r.nameCandidates.length && r.unknown.length > (r.messages.length + r.unknown.length) * 0.05 ? "讀不懂的行超過 5%，可能是沒看過的格式"
    : undefined;
  const found = chatGiven || refused ? undefined : await findChat(line, r, speakers);
  const chat = chatGiven ?? found?.chosen?.mid;
  if (chat && !names) names = await namesIn(line, chat);

  // 一對一：對方是檔頭上的人，另一個就是自己。群組一定要人確認
  let me = req.me;
  const other = chat?.startsWith("u") ? await line.nameOf(chat) : chat && isImportedChat(chat) && r.header?.direct ? r.header.chatName : undefined;
  if (me === undefined && other !== undefined && speakers.size <= 2) {
    const rest = [...speakers].filter((s) => s !== other && s !== r.header?.chatName);
    if (rest.length === speakers.size - 1) me = rest[0] ?? "";
  }
  const time = (m: LineTxtResult["messages"][number]) => {
    const [y, mo, d] = m.date.split("-").map(Number);
    const [h, min] = m.time.split(":").map(Number);
    return new Date(y, mo - 1, d, h, min).getTime() + shiftHours * HOUR;
  };
  const rows = r.messages.map((m): Row => ({
    time: time(m), fromName: m.name ?? "", text: m.text, ...(m.kind !== "text" && { kind: m.kind }),
  }));

  await breathe();

  const questions = {
    ...(r.needs?.type === "date-order" && { dateOrder: true }),
    ...(r.nameCandidates.length && { names: r.nameCandidates }),
    ...(!refused && !chat && { chat: true }),
    ...(!refused && !r.needs && chat && me === undefined && { me: true }),
  };
  const warnings: { type: string; line?: number; name?: string; hours?: number }[] = [...r.warnings];
  let head: Head | undefined;
  let view: ChatView | undefined;
  let added: number | undefined;
  if (!refused && rows.length && chat) {
    const { people, sameName } = peopleOf(line, chat, me ?? "", speakers, names!, req.people);
    warnings.push(...sameName.map((name) => ({ type: "same-name", name })));
    let from = Infinity, to = -Infinity;
    for (const { time } of rows) { from = Math.min(from, time); to = Math.max(to, time); }
    head = {
      id, at: Date.now(), file: basename(path), hash, chat, chatName: r.header?.chatName ?? basename(path), me: me ?? "", people,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, shiftHours, total: rows.length, from, to, unknown: r.unknown,
    };
    await breathe();
    view = viewWith(chat, { head, rows }).sync(readArchive());
    while (view.settle(2_000)) await breathe();
    added = view.list().filter((m) => m.imported === id).length;
    const hours = hoursOff(messagesOf(head, rows), view.real());
    if (hours) warnings.push({ type: "hours-off", hours });
  }
  const shown = (m: Row) => ({ ...m, time: new Date(m.time).toISOString() });
  const preview = {
    file: basename(path), hash,
    ...(already && { already: { id: already.id, at: already.head!.at, removed: already.removed } }),
    ...(refused && { refused }),
    questions,
    header: r.header?.raw, savedAt: r.savedAt,
    chat: chat ? { mid: chat, name: isImportedChat(chat) ? r.header?.chatName ?? basename(path) : found?.chosen?.name ?? (chat.startsWith("m") ? line.squareChats().find((c) => c.mid === chat)?.name : await line.nameOf(chat)) } : undefined,
    candidates: found?.candidates,
    me, suggestedMe: speakers.has(line.me.displayName) ? line.me.displayName : undefined,
    people: [...count].map(([name, n]) => ({ name, count: n, mid: head && midIn(head.people, name) })),
    total: rows.length,
    from: head?.from, to: head?.to, days: r.days.length,
    duplicates: added === undefined ? undefined : rows.length - added, added,
    unknown: r.unknown, warnings, shiftHours,
    sample: rows.length > 6 ? [...rows.slice(0, 3), ...rows.slice(-3)].map(shown) : rows.map(shown),
  };
  return { preview, head, rows, view };
}

export const previewImport = (line: Account, req: ImportRequest) => alone(async () => (await plan(line, req)).preview);

export const runImport = (line: Account, req: ImportRequest) => alone(async () => {
  const { preview, head, rows, view } = await plan(line, req);
  if (preview.refused) throw new Error(preview.refused);
  if (preview.already && !req.again) {
    const { id, at, removed } = preview.already;
    throw new Error(`這個檔在 ${new Date(at).toLocaleString()} 匯入過（${id}）${removed ? "，已經撤回，可以放回來" : ""}`);
  }
  const open = Object.keys(preview.questions);
  if (open.length || !head || !view) throw new Error(`還有問題要先回答：${open.join("、")}`);
  await writeBatch(head.id, function* () { yield JSON.stringify(head); for (const r of rows) yield JSON.stringify(r); }());
  known!.set(head.id, { id: head.id, removed: false, head });
  view.serve([...view.served.values()]); // 寫檔的這段期間，LINE 可能又給過
  views.set(head.chat, view);
  return { id: head.id, ...preview };
});
