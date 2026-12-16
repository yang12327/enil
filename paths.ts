import { connect as netConnect } from "node:net";
// daemon 與 client 共用的路徑。
import { createHash } from "node:crypto";
import { copyFileSync, chmodSync, existsSync, mkdirSync, realpathSync, renameSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, win32 } from "node:path";

/** 平台差異都收在這個檔，其他地方只問這個值或呼叫下面的函式。 */
export const IS_WINDOWS = process.platform === "win32";

/**
 * 這個帳號的狀態目錄。所有東西都掛在這底下，所以換掉它就等於換一個帳號 ——
 * socket、憑證、state、媒體、存檔一起搬，兩個帳號互相看不到對方。
 *
 * ENIL_STATE_DIR 直接指定完整路徑；沒給就沿用 XDG 慣例（多一層 enil/）。
 * 兩個都支援是因為 XDG_STATE_HOME 是「state 的根」，多帳號時會變成
 * ~/.local/state/enil-b/enil 這種多一層的路徑，能讀但不好看。
 */
const stateHome = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
export const STATE_DIR = process.env.ENIL_STATE_DIR || join(stateHome, "enil");
export const STATE_FILE = join(STATE_DIR, "state.json");
export const SOCK = sockPath(STATE_DIR);
export const MEDIA_DIR = join(STATE_DIR, "media");
export const STORAGE_FILE = join(STATE_DIR, "storage.json");
/** 收到的訊息一則一行，只增不刪 —— LINE 伺服器只留約兩週，要長期歷史只能自己存。 */
export const ARCHIVE_FILE = join(STATE_DIR, "archive.jsonl");
/** 群發紀錄，一次送出一行。同一個 --tag 重跑時靠它跳過已送出的對象。 */
export const SENT_FILE = join(STATE_DIR, "sent.jsonl");
/** 手機 app 連進來用的密碼。這個檔不存在，daemon 就不開 TCP 入口。 */
export const REMOTE_TOKEN_FILE = join(STATE_DIR, "remote-token");
/** APNs 的設定 { keyId, teamId, bundleId, keyFile }。沒有這個檔就不推手機。 */
export const APNS_FILE = join(STATE_DIR, "apns.json");
/** 手機 app 登記的推播 token，[{ token, sandbox }]。 */
export const PUSH_DEVICES_FILE = join(STATE_DIR, "push-devices.json");

/**
 * daemon 監聽的位置：Linux／macOS 是狀態目錄裡的 unix socket。
 *
 * Windows 的 node 不能 listen 檔案路徑（EACCES），只能用 named pipe。pipe 不在檔案系統裡，
 * 不會跟著狀態目錄走，所以名字要自己帶上目錄：預設目錄是 enil-default，其他是 enil-<路徑雜湊>。
 * 同一個目錄的不同寫法（大小寫、斜線、連結、8.3 短檔名）必須得到同一個名字 —— 不然兩個 daemon
 * 會各開各的 pipe、共用同一份憑證，互相洗掉。
 */
export function sockPath(stateDir: string, platform: string = process.platform, home = homedir()): string {
  if (platform !== "win32") return join(stateDir, "sock");
  const dir = winCanonical(stateDir);
  const isDefault = dir === winCanonical(win32.join(home, ".local", "state", "enil"));
  const name = isDefault ? "default" : createHash("sha256").update(dir).digest("hex").slice(0, 16);
  return `\\\\.\\pipe\\enil-${name}`;
}

/** 目錄可能還沒建（第一次跑），所以從最近的、已存在的上層解析，建好前後的結果才會一樣。 */
function winCanonical(dir: string): string {
  const abs = win32.resolve(dir);
  for (let d = abs; ; d = win32.dirname(d)) {
    try {
      return win32.join(realpathSync.native(d), win32.relative(d, abs)).toLowerCase();
    } catch {
      if (d === win32.dirname(d)) return abs.toLowerCase();
    }
  }
}

/**
 * rename 覆蓋。Windows 上目標正被別人開著（讀 state.json 的程式、防毒掃描）時會失敗，
 * 通常幾十毫秒就放開，所以等一下再試，最多約 0.6 秒；還是不行就照丟。
 */
export function replaceFile(from: string, to: string): void {
  for (let wait = 10; ; wait *= 2) {
    try {
      return renameSync(from, to);
    } catch (err) {
      const busy = ["EPERM", "EACCES", "EBUSY"].includes((err as NodeJS.ErrnoException).code ?? "");
      if (!IS_WINDOWS || !busy || wait > 320) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
    }
  }
}

/** 展開開頭的 ~。Windows 的人會打 ~\a.png；其他平台的反斜線是合法檔名，不能當分隔符。 */
export function expandHome(path: string, platform: string = process.platform, home = homedir()): string {
  return path.replace(platform === "win32" ? /^~(?=[\\/]|$)/ : /^~(?=\/|$)/, () => home);
}

/**
 * 建好 STATE_DIR，並把舊的 ./storage.json 搬進去。
 *
 * 憑證本來存在 CWD 的 `./storage.json`，而其他東西都在 STATE_DIR。差別會咬人：
 * 從別的目錄啟動 daemon 就找不到 refreshToken → 重新掃 QR → rotate 掉舊的那把，
 * 等於把原本那份憑證洗掉。這正是「同時只能有一個 process 持有 session」那條約束
 * 被 `cd` 一下就繞過的路。改放 STATE_DIR，路徑就跟從哪裡啟動無關了。
 *
 * 搬家只做一次：新檔已存在就不動舊的（只提醒一聲，那是殘留、可以刪）。
 */
export function prepareStorage(cwd = process.cwd()): void {
  mkdirSync(STATE_DIR, { recursive: true });
  const legacy = join(cwd, "storage.json");
  if (!existsSync(legacy)) return;
  if (existsSync(STORAGE_FILE)) {
    console.warn(`⚠️  ${legacy} 是舊位置的殘留（現在用 ${STORAGE_FILE}），可以刪掉。`);
    return;
  }
  try {
    renameSync(legacy, STORAGE_FILE);
  } catch {
    // 跨檔案系統 rename 會失敗（EXDEV）—— 先複製再刪，不要留下兩份憑證。
    copyFileSync(legacy, STORAGE_FILE);
    unlinkSync(legacy);
  }
  chmodSync(STORAGE_FILE, 0o600); // 憑證：只有自己讀得到
  console.log(`📦 憑證已搬家：${legacy} → ${STORAGE_FILE}`);
}

/**
 * daemon 是否已在跑。會自己登入的程式（例如 probe-e2ee）啟動前要問一下 ——
 * LINE 的 refresh token 是 rotate 的，第二個登入會把第一個的憑證洗掉。
 */
export function daemonAlive(): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = netConnect(SOCK);
    probe.on("connect", () => { probe.destroy(); resolve(true); });
    probe.on("error", () => resolve(false));
  });
}
