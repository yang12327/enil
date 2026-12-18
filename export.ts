// 匯出聊天記錄（官方格式的 txt）與完整備份（.enilbackup）。還原在 imports.ts，走跟匯入一樣的批次。
//
// txt 是給人看、給別的程式讀的，沒有加密，也沒有訊息編號。完整備份才還原得回來：
// 存檔的原始資料、每一批匯入與它的對應結果，一則不少。照片影片原檔、登入憑證、E2EE 私鑰、加密鑰匙都不放。
import { createHash } from "node:crypto";
import type { Msg } from "./line.js";
import { checkWrapped, keyId, newKey, unwrapKey, vaultOf, type Wrapped, wrapKey } from "./vault-format.js";

// ------------------------------------------------------------------ txt

const WEEKDAY = "日一二三四五六";
const pad = (n: number) => String(n).padStart(2, "0");
const dayOf = (d: Date) => `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
const clockOf = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;

/** 沒有文字的訊息，照官方檔案的寫法。 */
function textOf(m: Msg): string {
  if (m.text) return m.text;
  switch (m.contentType) {
    case "IMAGE": return "[照片]";
    case "VIDEO": return "[影片]";
    case "STICKER": return "[貼圖]";
    case "AUDIO": return "[語音訊息]";
    case "FILE": return m.fileName ? `[檔案] ${m.fileName}` : "[檔案]";
    case "LOCATION": return "[位置]";
    case "CALL": {
      if (!m.duration) return "☎ 未接來電";
      const s = Math.floor(m.duration / 1000);
      return `☎ 通話時間 ${Math.floor(s / 60)}:${pad(s % 60)}`;
    }
  }
  return m.flexText || m.altText || "";
}

/**
 * 多行的內容用雙引號包起來、裡面的引號寫成兩個，跟官方的檔一樣。
 * 單行的照原樣：包起來的話，讀的一方分不出那是外層的還是內文自己的引號。
 */
const cellOf = (text: string) => text.includes("\n") ? `"${text.replaceAll('"', '""')}"` : text;

/**
 * 一個聊天室的訊息寫成官方 LINE 匯出的 txt（Tab 分隔的版本），時間照這台電腦的時區。
 * direct：一對一，檔頭寫「與某某的聊天記錄」。messages 要已經去掉重複、排好。
 */
export function toLineTxt(chatName: string, direct: boolean, messages: readonly Msg[], now = new Date()): string {
  const out = [`[LINE] ${direct ? "與" : ""}${chatName}的聊天記錄`, `儲存日期：${dayOf(now)} ${clockOf(now)}`, ""];
  let day = "";
  for (const m of messages) {
    const d = new Date(m.time);
    if (dayOf(d) !== day) {
      if (day) out.push("");
      day = dayOf(d);
      out.push(`${day}（${WEEKDAY[d.getDay()]}）`);
    }
    // 名字裡的 Tab 會被當成欄位的分隔；換行會變成下一行
    out.push(`${clockOf(d)}\t${(m.fromName ?? "").replace(/[\t\r\n]+/g, " ")}\t${cellOf(textOf(m).replace(/\r\n?/g, "\n"))}`);
  }
  return "\ufeff" + out.join("\r\n") + "\r\n";
}


const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/i; // Windows 不給這些名字
/** 拿聊天室名稱當檔名：拿掉各系統不收的字，先截短再加序號（n 從 2 開始），後綴一定放得下。 */
export function fileNameOf(name: string, n = 1): string {
  let base = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").replace(/^[.\s]+|[.\s]+$/g, "").slice(0, 80) || "chat";
  if (RESERVED.test(base)) base = `_${base}`;
  return `${base}${n > 1 ? ` (${n})` : ""}.txt`;
}

// ------------------------------------------------------------------ 完整備份

export const BACKUP_FORMAT = "enil-backup";
const VERSION = 1;
/** 備份檔最大多大。寫的時候跟還原的時候是同一個數字，寫得出來就一定還原得了。 */
export const BACKUP_MAX_BYTES = 400 * 1024 * 1024;
/** 只放在本機的路徑，到了別台電腦也沒用。 */
const LOCAL_ONLY = ["mediaPath", "thumbPath", "fromAvatar"] as const;

/** 備份的第一行，不加密：只有認得出是備份、哪一版、怎麼解開。誰的、哪個聊天室放在加密的內容裡。 */
export interface BackupHead {
  format: typeof BACKUP_FORMAT;
  v: number;
  /** 有設密碼才有：內容用的鑰匙，被密碼包住 */
  key?: { kid: string; wrapped: Wrapped };
}
/** 內容的第一行。 */
export interface BackupMeta {
  /** 備份時登入的 LINE 帳號（mid）。別的帳號不能還原 */
  account: string;
  /** 只備份一個聊天室時是它的 mid；全部是 null */
  chat: string | null;
  created: number;
}

/** 一批匯入：第一行說明（含對應結果），後面一則一行，跟 imports/ 裡的檔一樣，只是沒加密。removed：撤回的。 */
export interface BackupBatch { head: string; rows: string[]; removed?: boolean }
export interface BackupContent {
  /** 存檔的原始資料，一則一行，同一則的每個版本都在 */
  archive: string[];
  batches: BackupBatch[];
}

/** 檔尾：總則數與檢查碼。檢查碼算的是前面每一行（原樣，含換行）。 */
interface Tail { end: true; total: number; sha256: string }

const bindOf = (h: BackupHead) => JSON.stringify([h.format, h.v, h.key?.kid ?? ""]);
const totalOf = (c: BackupContent) => c.archive.length + c.batches.reduce((n, b) => n + b.rows.length, 0);

/** 備份檔讀不了，或內容有問題做不出備份。訊息可以直接給人看，不含內容。 */
export class BackupError extends Error {}

const parse = (l: string): any => { try { return JSON.parse(l); } catch { return undefined; } };
const isMsg = (m: any) => typeof m?.id === "string" && typeof m.chat === "string" && typeof m.time === "number";
const isRow = (r: any) => typeof r?.time === "number" && typeof r.text === "string" && typeof r.fromName === "string";

/**
 * 內容對不對：存檔每一行、每一批的說明與每一則。備份前與還原前都走這裡，備份得出來的就還原得了。
 * 錯誤只講哪一批、幾行，不帶內容。回傳每一批的編號。
 */
export function checkContent(c: BackupContent): string[] {
  const bad = c.archive.filter((l) => !isMsg(parse(l))).length;
  if (bad) throw new BackupError(`存檔有 ${bad} 行壞了`);
  return c.batches.map((b, i) => {
    const h = parse(b.head);
    const id = typeof h?.id === "string" && /^[\w-]+$/.test(h.id) ? h.id : undefined;
    const name = id ? `匯入的 ${id} ` : `第 ${i + 1} 批匯入`;
    if (!id || typeof h.chat !== "string" || typeof h.people !== "object" || h.total !== b.rows.length) throw new BackupError(`${name}的說明壞了`);
    const ok = h.restored === "archive" ? isMsg : isRow;
    const broken = b.rows.filter((r) => !ok(parse(r))).length;
    if (broken) throw new BackupError(`${name}有 ${broken} 則壞了`);
    return id;
  });
}

const strip = (line: string): string => {
  const m = JSON.parse(line) as Record<string, unknown>;
  for (const k of LOCAL_ONLY) delete m[k];
  return JSON.stringify(m);
};

/**
 * 寫成備份檔的內容。有密碼時，除了第一行，每一行都用內容鑰匙加密（檔尾也是，改不了總數）。
 * 沒有密碼是明文，呼叫的人要先跟人確認過。內容有問題、或比還原收得下的大，就丟 BackupError，什麼都不給。
 */
export async function makeBackup(meta: BackupMeta, content: BackupContent, passphrase?: string, max = BACKUP_MAX_BYTES): Promise<string> {
  checkContent(content);
  const head: BackupHead = { format: BACKUP_FORMAT, v: VERSION };
  let seal = (s: string) => s;
  if (passphrase !== undefined) {
    const key = newKey();
    head.key = { kid: keyId(key), wrapped: undefined as unknown as Wrapped };
    head.key.wrapped = await wrapKey(passphrase, key, bindOf(head));
    const v = vaultOf(key);
    seal = (s) => v.seal("import", s);
  }
  const lines = [JSON.stringify(head), seal(JSON.stringify({ meta }))];
  for (const l of content.archive) lines.push(seal(JSON.stringify({ a: strip(l) })));
  for (const b of content.batches) {
    lines.push(seal(JSON.stringify({ h: b.head, n: b.rows.length, ...(b.removed && { removed: true }) })));
    for (const r of b.rows) lines.push(seal(JSON.stringify({ r })));
  }
  const body = lines.map((l) => l + "\n").join("");
  const tail: Tail = { end: true, total: totalOf(content), sha256: createHash("sha256").update(body).digest("hex") };
  const text = body + seal(JSON.stringify(tail)) + "\n";
  const bytes = Buffer.byteLength(text);
  if (bytes > max) {
    throw new BackupError(`備份會有 ${Math.ceil(bytes / 1024 / 1024)} MB，超過還原收得下的 ${Math.floor(max / 1024 / 1024)} MB。請改成一個聊天室一個備份`);
  }
  return text;
}

/**
 * 做好一份備份檔、讀回來核對過才交出去。CLI 寫檔和網頁下載都走這裡，做出來的是同一個格式。
 * 密碼不會出現在錯誤訊息裡。
 */
export async function backupFile(meta: BackupMeta, content: BackupContent, passphrase?: string): Promise<string> {
  const text = await makeBackup(meta, content, passphrase);
  try { await readBackup(text, passphrase); } catch (err) {
    throw new BackupError(`做好的備份讀不回來：${(err as Error).message}`);
  }
  return text;
}

/** 備份檔的建議檔名。 */
export const backupNameOf = (created: number) => {
  const d = new Date(created);
  return `enil-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.enilbackup`;
};

/** 只看第一行：認不認得、有沒有密碼。 */
export function backupHeadOf(text: string): BackupHead {
  const end = text.indexOf("\n");
  const h = parse(end < 0 ? "" : text.slice(0, end)) as BackupHead | undefined;
  if (h?.format !== BACKUP_FORMAT) throw new BackupError("不是 enil 的備份檔");
  if (h.v !== VERSION) throw new BackupError(`備份檔是第 ${h.v} 版，這個 enil 只讀得懂第 ${VERSION} 版，要先更新`);
  if (h.key !== undefined) {
    if (typeof h.key?.kid !== "string") throw new BackupError("備份檔的說明壞了");
    try { checkWrapped(h.key.wrapped); } catch (err) { throw new BackupError((err as Error).message); }
  }
  return h;
}

/**
 * 整份讀進來、全部核對過才回傳：密碼錯、被截斷、被改過、內容壞了都丟 BackupError，什麼都不給。
 * 不檢查帳號，那要跟現在登入的比，由呼叫的人做。
 */
export async function readBackup(text: string, passphrase?: string): Promise<{ head: BackupHead; meta: BackupMeta; content: BackupContent; total: number }> {
  const head = backupHeadOf(text);
  if (!text.endsWith("\n")) throw new BackupError("備份檔不完整：被截斷了");
  const lines = text.slice(0, -1).split("\n");
  let open = (s: string) => s;
  if (head.key) {
    if (!passphrase) throw new BackupError("這個備份有密碼，要給密碼");
    let key: Buffer;
    try { key = await unwrapKey(passphrase, head.key.wrapped, bindOf(head)); } catch { throw new BackupError("密碼不對，或備份檔被改過"); }
    if (keyId(key) !== head.key.kid) throw new BackupError("備份檔被改過");
    const v = vaultOf(key);
    open = (s) => { try { return v.open("import", s); } catch { throw new BackupError("備份檔被改過，或內容不完整"); } };
  }
  const json = <T>(s: string): T => { try { return JSON.parse(open(s)); } catch (err) { throw err instanceof BackupError ? err : new BackupError("備份檔被改過，或內容不完整"); } };

  if (lines.length < 3) throw new BackupError("備份檔不完整：被截斷了");
  const tail = json<Partial<Tail>>(lines.at(-1)!);
  if (tail.end !== true) throw new BackupError("備份檔不完整：被截斷了");
  const body = lines.slice(0, -1).map((l) => l + "\n").join("");
  if (createHash("sha256").update(body).digest("hex") !== tail.sha256) throw new BackupError("備份檔被改過：檢查碼不符");

  const meta = json<{ meta?: BackupMeta }>(lines[1]).meta;
  if (typeof meta?.account !== "string" || !meta.account || (meta.chat !== null && typeof meta.chat !== "string") || typeof meta.created !== "number") {
    throw new BackupError("備份檔的說明壞了");
  }
  const content: BackupContent = { archive: [], batches: [] };
  let want = 0;
  for (const line of lines.slice(2, -1)) {
    const x = json<{ a?: string; h?: string; n?: number; r?: string; removed?: boolean }>(line);
    if (typeof x.a === "string" && !want) content.archive.push(x.a);
    else if (typeof x.h === "string" && Number.isInteger(x.n) && !want) {
      content.batches.push({ head: x.h, rows: [], ...(x.removed === true && { removed: true }) });
      want = x.n!;
    } else if (typeof x.r === "string" && want) { content.batches.at(-1)!.rows.push(x.r); want--; }
    else throw new BackupError("備份檔被改過：內容的順序不對");
  }
  if (want) throw new BackupError("備份檔不完整：有一批少了幾則");
  const total = totalOf(content);
  if (total !== tail.total) throw new BackupError(`備份檔不完整：應該有 ${tail.total} 則，只有 ${total} 則`);
  checkContent(content);
  return { head, meta, content, total };
}
