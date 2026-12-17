// 匯入官方 LINE 匯出的 txt：預覽、匯入、撤回、改對應，以及把匯入的跟存檔合在一起看。
// 讀 txt 在 line-txt.ts，去掉重複在 import-merge.ts，讀寫檔案在 archive.ts。
//
// 匯入的訊息不經過 onIncoming，所以不會提醒、不算未讀，也不影響補抓的起點。
import { createHash, randomBytes } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import { batchFiles, BrokenBatch, byPlace, deleteBatch, moveBatch, readArchive, readBatch, readBatchHead, writeBatch } from "./archive.js";
import { ChatView, hoursOff, NO_MID } from "./import-merge.js";
import { borrow } from "./import-upload.js";
import type { Line, Msg } from "./line.js";
import { type LineTxtResult, parseLineTxt } from "./line-txt.js";
import { expandHome } from "./paths.js";
import { latest } from "./search.js";
import { requireVault } from "./vault.js";
import { VaultError } from "./vault-store.js";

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
  /** 檔案裡的名字 → mid，含自己。沒有的、空的就照檔案裡的名字顯示 */
  people: Record<string, string>;
  /** people 裡哪些是人手動指定的（含指定不要對）。其他的換聊天室時重新對 */
  given: string[];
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
  /** 檔案在這台電腦的位置。網頁傳來的用 upload */
  path?: string;
  /** importUploadStart 給的 id，傳完的檔在記憶體裡 */
  upload?: string;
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
type Account = Pick<Line, "me" | "chatList" | "squareChats" | "members" | "nameOf">;

// ------------------------------------------------------------------ 已經匯入的

const SEPARATE = "imported-";
/** 「另外放」的聊天室：LINE 上沒有，只能看。 */
export const isImportedChat = (chat: unknown): boolean => typeof chat === "string" && chat.startsWith(SEPARATE);

interface Entry { id: string; removed: boolean; head?: Head; error?: string }
let known: Map<string, Entry> | undefined;
/** 有匯入訊息的聊天室，用到才建。 */
const views = new Map<string, ChatView>();

/** 這一批讀不了的原因。錯誤原文可能帶著路徑或訊息內容，不能直接給出去。沒有鑰匙是全部都讀不了，照丟。 */
const reasonOf = (err: unknown): string => {
  if (err instanceof VaultError) throw err;
  return err instanceof BrokenBatch ? err.message : `檔案讀不了（${(err as NodeJS.ErrnoException).code ?? "不明"}）`;
};
const parsed = <T>(line: string, what: string, ok: (x: T) => boolean): T => {
  try { const x = JSON.parse(line) as T; if (ok(x)) return x; } catch { /* 下面講 */ }
  throw new BrokenBatch(`${what}壞了`);
};
const headOf = (line: string) => parsed<Head>(line, "說明", (h) => typeof h.chat === "string" && typeof h.people === "object");
const rowOf = (line: string, i: number) => parsed<Row>(line, `第 ${i + 1} 則`, (r) => typeof r.time === "number" && typeof r.text === "string" && typeof r.fromName === "string");

function load(id: string, removed: boolean): Entry {
  const e: Entry = { id, removed };
  try {
    if (removed) e.head = headOf(readBatchHead(id, true)); // 撤回的還用不到內容
    else {
      const { head, total } = readBatch(id, false);
      e.head = headOf(head);
      if (e.head.total !== total) throw new BrokenBatch(`應該有 ${e.head.total} 則，只有 ${total} 則`);
    }
  } catch (err) {
    e.error = reasonOf(err);
  }
  return e;
}

/** 有哪些批次，先匯入的在前。該有鑰匙卻沒有就丟錯，不能當成沒匯入過。 */
function entries(): Entry[] {
  requireVault();
  known ??= new Map(batchFiles().map(({ id, removed }) => [id, load(id, removed)]));
  return [...known.values()].sort((a, b) => (a.head?.at ?? 0) - (b.head?.at ?? 0));
}

/** 名字可能剛好是 constructor 之類的，不能直接拿物件查。 */
const midIn = (people: Record<string, string>, name: string) => Object.hasOwn(people, name) ? people[name] : undefined;

const messagesOf = (head: Head, rows: Row[]): Msg[] => rows.map((r, i) => ({
  id: `${NO_MID}${head.id}-${i + 1}`,
  chat: head.chat,
  from: r.fromName && (midIn(head.people, r.fromName) || NO_MID + r.fromName),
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

/** 沒撤回、讀得了的。 */
const usable = () => entries().flatMap((e) => e.removed || e.error || !e.head ? [] : [e.head]);

/** 某聊天室已經匯入的，後面可以再加一批還沒寫進去的。讀到壞掉的一批就記下來、略過。 */
function viewWith(chat: string, extra?: { head: Head; rows: Row[] }): ChatView {
  const batches = usable().filter((head) => head.chat === chat).flatMap((head) => {
    try { return [{ id: head.id, rows: messagesOf(head, readBatch(head.id, false).rows().map(rowOf)) }]; }
    catch (err) { known!.get(head.id)!.error = reasonOf(err); return []; }
  });
  if (extra) batches.push({ id: extra.head.id, rows: messagesOf(extra.head, extra.rows) });
  return new ChatView(chat, batches, views.get(chat)?.served);
}

/** 某聊天室合在一起的樣子。沒有匯入過就是 undefined。 */
export function importedView(chat: string): ChatView | undefined {
  if (!usable().some((head) => head.chat === chat)) return undefined;
  let v = views.get(chat);
  if (!v) views.set(chat, v = viewWith(chat));
  return v;
}

/** 存檔加上匯入的，去掉重複，沒有順序。給 chat 就只保證那個聊天室的齊全。讀不了的那幾批要另外問 missingImports()。 */
export function withImports(lines: readonly string[], chat?: string): Iterable<Msg> {
  const chats = new Set(usable().map((head) => head.chat).filter((c) => chat === undefined || c === chat));
  if (!chats.size) return latest(lines);
  return function* () {
    for (const m of latest(lines)) if (!chats.has(m.chat)) yield m;
    for (const c of chats) yield* importedView(c)!.sync(lines).saved();
  }();
}

/** 讀不了、所以沒算進去的那幾批。說明壞掉的不知道是哪個聊天室的，問哪個都會給。 */
export const missingImports = (chat?: string): { import: string; error: string }[] => entries().flatMap((e) =>
  !e.removed && e.error && (chat === undefined || !e.head || e.head.chat === chat) ? [{ import: e.id, error: e.error }] : []);

/** 匯入的訊息，一則一行，格式跟存檔一樣。 */
export function importedLines(lines: readonly string[], chat?: string, since = -Infinity): string[] {
  const out: Msg[] = [];
  for (const m of withImports(lines, chat)) if (m.imported && (!chat || m.chat === chat) && m.time >= since) out.push(m);
  return out.sort(byPlace).map((m) => JSON.stringify(m));
}

/** 「另外放」的聊天室，最近有訊息的在前。 */
export function importedChats(): { mid: string; name: string; lastTime: number; readOnly: true }[] {
  return usable().flatMap((head) =>
    isImportedChat(head.chat) ? [{ mid: head.chat, name: head.chatName, lastTime: head.to, readOnly: true as const }] : [])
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
  try { return await work(); } catch (err) {
    const { code, path } = err as NodeJS.ErrnoException;
    throw path ? new Error(`檔案讀寫失敗（${code}）`) : err; // 原本的錯誤帶著路徑
  } finally { busy = false; }
}

function entry(id: unknown, removed: boolean): Entry {
  entries();
  const e = known!.get(String(id));
  if (!e) throw new Error("沒有這次匯入");
  if (e.removed !== removed) throw new Error(removed ? "還沒撤回" : "已經撤回了，要先放回來");
  return e;
}

/** 撤回（removed）或放回來。 */
export const moveImport = (id: unknown, removed: boolean) => alone(() => {
  const e = entry(id, !removed);
  moveBatch(e.id, removed);
  known!.set(e.id, load(e.id, removed));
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

/** 改對到哪個聊天室、誰是誰。沒給的不變；換聊天室時，自動對到的重新對。preview：只看結果，不寫。 */
export const editImport = (line: Account, req: { import: string; preview?: boolean } & Pick<ImportRequest, "chat" | "separate" | "me" | "people">) => alone(async () => {
  const e = entry(req.import, false);
  if (!e.head || e.error) throw new Error(`這一批讀不了：${e.error}`);
  const old = e.head;
  let rows: string[];
  const speakers = new Set<string>();
  try { (rows = readBatch(e.id, false).rows()).forEach((l, i) => speakers.add(rowOf(l, i).fromName)); } catch (err) { throw new Error(`這一批讀不了：${reasonOf(err)}`); }
  speakers.delete("");
  const chat = req.separate ? SEPARATE + e.id : checkedChat(req.chat ?? old.chat);
  const me = req.me ?? old.me;
  const moved = chat !== old.chat;
  // 沒換聊天室也沒換自己是誰，就沒有人要重新對，不用問 LINE
  if (req.preview) forget();
  const names = moved || me !== old.me ? await namesIn(line, chat) : new Map<string, Set<string>>();
  // 現在還在的人。存檔裡以前的發話者不算；社群查不到，所以是空的
  const here = new Set(!moved ? [] : chat.startsWith("u") ? [chat] : chat.startsWith("c") ? (await membersOf(line, chat)).map((m) => m.mid) : []);
  const keep: Record<string, string> = {};
  const given = new Set(Object.keys(req.people ?? {}));
  const confirm: { name: string; was: string }[] = [];
  for (const name of speakers) {
    const was = midIn(old.people, name) ?? "";
    if (given.has(name) || (name === req.me && !chat.startsWith("m"))) continue; // 這次指定的蓋過以前的。社群裡自己的代號不會自動對，以前指定的要留
    if (!old.given.includes(name)) {
      if (!moved && name !== me && name !== old.me) keep[name] = was;
    } else if (!moved || !was || isImportedChat(chat) || here.has(was) || (was === line.me.mid && !chat.startsWith("m"))) {
      keep[name] = was;
      given.add(name);
    } else confirm.push({ name, was }); // 手動指定的人，看不出還在不在新的聊天室裡
  }
  const head: Head = {
    ...old, chat, me, given: [...given],
    people: peopleOf(line, chat, me, speakers, names, { ...keep, ...req.people }).people,
  };
  const { unknown: _, ...shown } = head;
  if (req.preview) return { ...shown, confirm };
  await writeBatch(e.id, function* () { yield JSON.stringify(head); yield* rows; }());
  forget();
  views.delete(old.chat);
  views.delete(chat);
  e.head = head;
  return { ...shown, confirm };
});

// ------------------------------------------------------------------ 預覽與匯入

/** 最近一次預覽問過 LINE 的，馬上匯入就不再問。換了連線、過五分鐘、再預覽一次，都重新問。 */
let asked: { line?: Account; at: number; answers: Map<string, Promise<any>> };
const forget = (line?: Account) => { asked = { line, at: Date.now(), answers: new Map() }; };
forget();
function once<T>(line: Account, key: string, ask: () => Promise<T>): Promise<T> {
  if (asked.line !== line || Date.now() - asked.at > 5 * 60_000) forget(line);
  const { answers } = asked;
  const answer: Promise<T> = answers.get(key) ?? ask();
  answers.set(key, answer);
  answer.catch(() => answers.delete(key));
  return answer;
}
const membersOf = (line: Account, chat: string) => once(line, chat, () => line.members(chat));

/** 聊天室裡的人：名字 → 有哪些 mid。成員加上存檔裡出現過的。 */
async function namesIn(line: Account, chat: string): Promise<Map<string, Set<string>>> {
  const names = new Map<string, Set<string>>();
  const add = (name: string, mid: string) => {
    if (mid !== line.me.mid && !mid.startsWith(name)) names.set(name, (names.get(name) ?? new Set()).add(mid)); // 不知道名字時是代號的開頭
  };
  if (chat.startsWith("u")) add(await line.nameOf(chat), chat);
  if (chat.startsWith("c")) for (const m of await membersOf(line, chat)) add(m.name, m.mid);
  if (!isImportedChat(chat)) for (const m of latest(readArchive())) if (m.chat === chat && m.from && m.fromName) add(m.fromName, m.from);
  return names;
}

function checkedChat(chat: string): string {
  if (isImportedChat(chat) || /^[ucrm]\w+$/.test(chat)) return chat;
  throw new Error("chat 不是聊天室的代號");
}

/** 檔案裡的每個名字是誰。同名的不猜，也回報出來。 */
function peopleOf(
  line: Account, chat: string, me: string, speakers: Set<string>, names: Map<string, Set<string>>, given: Record<string, string> = {},
): { people: Record<string, string>; sameName: string[] } {
  if (me && !speakers.has(me)) throw new Error("me 給的名字不在檔案裡");
  if (Object.keys(given).some((n) => !speakers.has(n))) throw new Error("people 有不在檔案裡的名字");
  const people: Record<string, string> = {};
  const sameName: string[] = [];
  for (const name of speakers) {
    const mids = [...names.get(name) ?? []];
    if (mids.length > (name === me ? 0 : 1)) sameName.push(name);
    // 在社群裡自己的代號是另一個，同名的不一定是自己，所以不猜
    const mid = midIn(given, name) ?? (name !== me ? mids.length === 1 ? mids[0] : undefined : chat.startsWith("m") ? undefined : line.me.mid);
    if (mid !== undefined) people[name] = mid;
  }
  return { people, sameName };
}

/** 檔頭的名字最像哪些聊天室。只有一個完全相同、裡面的人也對得上，才先選好。 */
async function findChat(line: Account, r: LineTxtResult, speakers: Set<string>) {
  const all = [
    ...(await once(line, "chats", () => line.chatList(Number.MAX_SAFE_INTEGER))).map(({ mid, name, type, lastTime }) => ({ mid, name, type, lastTime })),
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
async function plan(line: Account, req: ImportRequest, sent?: { name: string; bytes: Buffer }) {
  const path = sent?.name ?? expandHome(String(req.path ?? ""));
  if (!sent && (await stat(path)).size > MAX_BYTES) throw new Error("檔案超過 200 MB");
  let bytes: Buffer | undefined = sent?.bytes ?? await readFile(path);
  const hash = createHash("sha256").update(bytes).digest("hex");
  const already = entries().findLast((e) => e.head?.hash === hash);
  const id = Date.now().toString(36) + randomBytes(3).toString("hex");
  const shiftHours = req.shiftHours ?? 0;
  if (!Number.isInteger(shiftHours) || Math.abs(shiftHours) > 26) throw new Error("時差要是整數小時");

  const chatGiven = req.separate ? SEPARATE + id : req.chat === undefined ? undefined : checkedChat(String(req.chat));
  let names = chatGiven ? await namesIn(line, chatGiven) : undefined;
  // 空格分隔的版本要先知道有誰，才切得開名字與內容
  const r = parseLineTxt(bytes, { dateOrder: req.dateOrder, names: [...req.names ?? [], ...names ? [line.me.displayName, ...names.keys()] : []] });
  bytes = undefined; // 可能有上百 MB，用完就放掉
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
  r.messages = [];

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
      id, at: Date.now(), file: basename(path), hash, chat, chatName: r.header?.chatName ?? basename(path), me: me ?? "", people, given: Object.keys(req.people ?? {}),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, shiftHours, total: rows.length, from, to, unknown: r.unknown,
    };
    await breathe();
    view = viewWith(chat, { head, rows }).sync(readArchive());
    while (view.settle(2_000)) await breathe();
    added = view.list().reduce((n, m) => n + Number(m.imported === id), 0);
    const hours = hoursOff(rows, view.real());
    if (hours) warnings.push({ type: "hours-off", hours });
    if (missingImports(chat).length) warnings.push({ type: "broken-import" });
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

/** 網頁傳來的檔借來用；匯入成功（done）才丟掉，其他情況還回去。 */
async function withUpload<T>(req: ImportRequest, work: (sent?: { name: string; bytes: Buffer }) => Promise<{ result: T; done: boolean }>): Promise<T> {
  if (req.upload !== undefined && req.path !== undefined) throw new Error("upload 和 path 只能給一個");
  const sent = req.upload === undefined ? undefined : borrow(req.upload);
  let done = false;
  try { const r = await work(sent); done = r.done; return r.result; } finally { sent?.release(done); }
}

export const previewImport = (line: Account, req: ImportRequest) => alone(() => {
  forget();
  return withUpload(req, async (sent) => ({ result: (await plan(line, req, sent)).preview, done: false }));
});

export const runImport = (line: Account, req: ImportRequest) => alone(() => withUpload(req, async (sent) => {
  const { preview, head, rows, view } = await plan(line, req, sent);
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
  forget();
  return { result: { id: head.id, ...preview }, done: true };
}));
