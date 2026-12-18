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
/** 一次只放一份：新的匯出會取代還沒拿完的。 */
let current: Download | undefined;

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

/** 放一份做好的檔，回網頁要的說明。上限跟備份還原同一個數字。 */
export function offer(name: string, text: string) {
  const bytes = Buffer.from(text);
  if (bytes.length > BACKUP_MAX_BYTES) {
    throw new BackupError(`檔案會有 ${Math.ceil(bytes.length / 1024 / 1024)} MB，超過 ${Math.floor(BACKUP_MAX_BYTES / 1024 / 1024)} MB。請改成一個聊天室一個檔`);
  }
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
