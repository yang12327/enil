// 網頁傳來的聊天記錄檔：分段收進記憶體，收齊後交給 imports.ts 的預覽與匯入，跟指令走同一套。
//
// 不寫暫存檔：內容是明文的對話，落地就會留在硬碟上。加密開著時，寫進 imports/ 的照常加密。
// 手機切到背景時連線會斷，已收到的留 10 分鐘，回來從斷掉的地方接著傳。
import { createHash, randomBytes } from "node:crypto";
import { basename } from "node:path";
import { requireVault } from "./vault.js";

/** 每段最多這麼大（解開 base64 之後）。 */
export const UPLOAD_CHUNK = 1024 * 1024;
/** 比這大的請在電腦上用指令匯入。 */
export const UPLOAD_MAX = 32 * 1024 * 1024;
/** 多久沒動靜就丟掉。 */
let keep = 10 * 60_000;
/** 只給測試用：縮短等待。 */
export const setUploadKeep = (ms: number) => { keep = ms; };

interface Upload { id: string; name: string; size: number; sha256: string; bytes: Buffer; received: number; timer?: NodeJS.Timeout }
/** 一次只收一個。 */
let current: Upload | undefined;

function touch(u: Upload): void {
  clearTimeout(u.timer);
  u.timer = setTimeout(() => drop(u.id), keep);
  u.timer.unref();
}

const status = (u: Upload) => ({ upload: u.id, received: u.received, size: u.size, chunk: UPLOAD_CHUNK, done: u.received === u.size });

/**
 * 開始傳，或接著傳：同一個檔（大小與雜湊都一樣）還留著，就回已經收到多少。
 * 正在收別的檔就拒絕，要先取消。
 */
export function uploadStart(req: { name?: unknown; size?: unknown; sha256?: unknown }) {
  requireVault(); // 等鑰匙時不收，先說原因
  const size = Number(req.size);
  const sha256 = String(req.sha256 ?? "").toLowerCase();
  if (!Number.isSafeInteger(size) || size <= 0) throw new Error("size 要是正整數（位元組）");
  if (size > UPLOAD_MAX) throw new Error("檔案超過 32 MB，請在電腦上用 cli.ts import 匯入");
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error("sha256 要是 64 個十六進位字");
  if (current?.size === size && current.sha256 === sha256) { touch(current); return status(current); }
  if (current) throw new Error("正在收另一個檔，先取消它或等它過期");
  const name = basename(String(req.name ?? "")).slice(0, 200) || "聊天記錄.txt";
  current = { id: randomBytes(8).toString("hex"), name, size, sha256, bytes: Buffer.alloc(size), received: 0 };
  touch(current);
  return status(current);
}

function get(id: unknown): Upload {
  if (!current || current.id !== id) throw new Error("沒有這次上傳，可能已經過期，請重新傳");
  return current;
}

/** 收一段。offset 要接在已經收到的後面；不對就說要從哪裡接。收齊時核對雜湊，對不上就整個丟掉。 */
export function uploadChunk(req: { upload?: unknown; offset?: unknown; b64?: unknown }) {
  const u = get(req.upload);
  if (Number(req.offset) !== u.received) throw new Error(`要從第 ${u.received} 個位元組接著傳`);
  const part = Buffer.from(String(req.b64 ?? ""), "base64");
  if (!part.length || part.length > UPLOAD_CHUNK) throw new Error("每段要有內容，最多 1 MB");
  if (u.received + part.length > u.size) throw new Error("比一開始說的大小還多");
  part.copy(u.bytes, u.received);
  u.received += part.length;
  touch(u);
  if (u.received === u.size && createHash("sha256").update(u.bytes).digest("hex") !== u.sha256) {
    drop(u.id);
    throw new Error("收到的內容跟雜湊對不上，請重新傳");
  }
  return status(u);
}

/** 取消。不給 id 就取消正在收的那個。 */
export function uploadCancel(req: { upload?: unknown }) {
  if (req.upload === undefined ? current : current?.id === req.upload) drop(current!.id);
  return { canceled: true };
}

/** 收齊的檔，給預覽與匯入用。用到就再留 10 分鐘。 */
export function uploaded(id: unknown): { name: string; bytes: Buffer } {
  const u = get(id);
  if (u.received !== u.size) throw new Error(`還沒傳完：${u.received}／${u.size}`);
  touch(u);
  return u;
}

/** 丟掉，記憶體裡的內容先清成 0。 */
export function drop(id: string): void {
  if (current?.id !== id) return;
  clearTimeout(current.timer);
  current.bytes.fill(0);
  current = undefined;
}
