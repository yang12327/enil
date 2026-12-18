// 網頁要下載的匯出檔（官方格式 txt、.enilbackup）：daemon 做好整份放在記憶體，網頁一段一段拿。
//
// 不寫暫存檔：txt 和沒設密碼的備份是明文的對話。格式只在 export.ts 一份，網頁只負責存檔。
// 手機切到背景時連線會斷，做好的留 10 分鐘，回來從斷掉的地方接著拿。
import { createHash, randomBytes } from "node:crypto";
import { BACKUP_MAX_BYTES, BackupError } from "./export.js";
import { requireVault } from "./vault.js";

/** 每段多大（解開 base64 之前的原始位元組）。跟上傳一樣。 */
export const DOWNLOAD_CHUNK = 1024 * 1024;
/** 多久沒動靜就丟掉。 */
let keep = 10 * 60_000;
/** 只給測試用：縮短等待。 */
export const setDownloadKeep = (ms: number) => { keep = ms; };

interface Download { id: string; name: string; bytes: Buffer; sha256: string; timer?: NodeJS.Timeout }
/** 一次只放一份：後開始的匯出會取代先開始的，不管誰先做好。 */
let current: Download | undefined;
/** 每個網頁匯出一開始就拿一個號碼，越晚開始越大。 */
let issued = 0;
export const ticket = () => ++issued;
/** 備份一次只做一份，其餘排隊：每份都要整份放在記憶體裡。 */
let line: Promise<unknown> = Promise.resolve();

const SUPERSEDED = "有更新的匯出開始了，這一份不做了";

/**
 * 排隊做備份。輪到時已經有更晚開始的匯出，就不做了（不讀內容）。
 * 排隊要在讀內容之前：不然每個排隊的都先把整份內容抓在手上。
 */
export function inTurn<T>(t: number, work: () => Promise<T>): Promise<T> {
  const run = line.then(() => {
    if (issued > t) throw new Error(SUPERSEDED);
    return work();
  });
  line = run.catch(() => {});
  return run;
}

function touch(d: Download): void {
  clearTimeout(d.timer);
  d.timer = setTimeout(() => drop(d.id), keep);
  d.timer.unref();
}

/** 丟掉，記憶體裡的內容先清成 0。 */
function drop(id: string): void {
  if (current?.id !== id) return;
  clearTimeout(current.timer);
  current.bytes.fill(0);
  current = undefined;
}

/**
 * 放一份做好的檔，回網頁要的說明。t 是一開始拿的號碼：做好時已經有更晚開始的匯出（不管做好了沒、取消了沒），就不放、也不動原本那份。
 * 上限跟備份還原同一個數字。沒放成（太大、被取代）的時候，原本那份照樣留著。
 */
export function offer(t: number, name: string, text: string) {
  const size = Buffer.byteLength(text); // 先算大小，太大的不必先配一整塊
  if (size > BACKUP_MAX_BYTES) {
    throw new BackupError(`檔案會有 ${Math.ceil(size / 1024 / 1024)} MB，超過網頁能下載的 ${Math.floor(BACKUP_MAX_BYTES / 1024 / 1024)} MB，請在電腦上用 cli.ts export 或 backup`);
  }
  if (issued > t) throw new Error(SUPERSEDED); // 跟最新發出的號碼比：後開始的還在排隊、或已經被取消，都不能讓舊的放進來
  const bytes = Buffer.from(text);
  if (current) drop(current.id);
  current = { id: randomBytes(8).toString("hex"), name, bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
  touch(current);
  return { download: current.id, name, size: bytes.length, sha256: current.sha256, chunk: DOWNLOAD_CHUNK };
}

/** 拿一段。offset 可以是任何已經拿到的位置（斷線後接著拿）。拿到最後一段不會自動丟，要 exportCancel 或等它過期。 */
export function downloadChunk(req: { download?: unknown; offset?: unknown }) {
  requireVault(); // 鎖著就先說原因
  const d = current;
  if (!d || d.id !== req.download) throw new Error("沒有這次匯出，可能已經過期或被新的匯出取代，請重新匯出");
  const { offset } = req;
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 || offset >= d.bytes.length) {
    throw new Error(`offset 要是 0 到 ${d.bytes.length - 1} 的整數`);
  }
  const part = d.bytes.subarray(offset, offset + DOWNLOAD_CHUNK);
  touch(d);
  return { offset, b64: part.toString("base64"), done: offset + part.length === d.bytes.length };
}

/** 拿完了或不要了。不給 id 就丟掉現在那份。 */
export function downloadCancel(req: { download?: unknown }) {
  if (!current || (req.download !== undefined && current.id !== req.download)) return { canceled: false, reason: "沒有這次匯出" };
  drop(current.id);
  return { canceled: true };
}
