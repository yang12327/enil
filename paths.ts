import { connect as netConnect, type Server } from "node:net";
// daemon 與 client 共用的路徑。
import { createHash } from "node:crypto";
import { copyFileSync, chmodSync, existsSync, mkdirSync, realpathSync, renameSync, rmSync, statSync, unlinkSync } from "node:fs";
import { homedir, userInfo } from "node:os";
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
export const SOCK = sockPaths(STATE_DIR)[0];
export const MEDIA_DIR = join(STATE_DIR, "media");
export const STORAGE_FILE = join(STATE_DIR, "storage.json");
/** 收到的訊息一則一行，只增不刪 —— LINE 伺服器只留約兩週，要長期歷史只能自己存。 */
export const ARCHIVE_FILE = join(STATE_DIR, "archive.jsonl");
/** 從官方 LINE 的 txt 匯入的訊息，一批一個檔；removed/ 是撤回的。見 archive.ts。 */
export const IMPORTS_DIR = join(STATE_DIR, "imports");
/** 離線補抓的進度與補不回來的區間，見 catchup.ts。 */
export const CATCHUP_FILE = join(STATE_DIR, "catchup.json");
/** 群發紀錄，一次送出一行。同一個 --tag 重跑時靠它跳過已送出的對象。 */
export const SENT_FILE = join(STATE_DIR, "sent.jsonl");
/** 手機 app 連進來用的密碼。這個檔不存在，daemon 就不開 TCP 入口。 */
export const REMOTE_TOKEN_FILE = join(STATE_DIR, "remote-token");
/** APNs 的設定 { keyId, teamId, bundleId, keyFile }。沒有這個檔就不推手機。 */
export const APNS_FILE = join(STATE_DIR, "apns.json");
/** 手機 app 登記的推播 token，[{ token, sandbox }]。 */
export const PUSH_DEVICES_FILE = join(STATE_DIR, "push-devices.json");

/**
 * daemon 監聽的位置，第一個給用戶端連。Linux／macOS 只有狀態目錄裡的 unix socket。
 *
 * Windows 的 node 不能 listen 檔案路徑（EACCES），只能用 named pipe。pipe 不在檔案系統裡，
 * 不會跟著狀態目錄走，所以名字用資料夾的識別碼（磁碟序號＋檔案編號）：不同資料夾一定不同，
 * 同一個資料夾不管路徑怎麼寫、誰來開都一樣。不要改成比對路徑字串 —— 大小寫規則自己算不準。
 *
 * 預設資料夾另外多一個固定的名字 enil-default。識別碼那條照樣要聽：別的 Windows 使用者開同一個
 * 資料夾時不會認為它是預設，靠這條才擋得住第二個 daemon（兩個共用一份憑證會互相洗掉）。
 *
 * 資料夾還不存在就沒有識別碼，回傳的名字不會有人聽；daemon 要先建好資料夾再呼叫。
 */
export function sockPaths(stateDir: string, platform: string = process.platform, home?: string): string[] {
  if (platform !== "win32") return [join(stateDir, "sock")];
  const id = folderId(stateDir);
  if (!id) return [`\\\\.\\pipe\\enil-none-${sha(win32.resolve(stateDir))}`];
  const own = `\\\\.\\pipe\\enil-${id}`;
  // 用帳號登記的家目錄，不用 homedir()：後者看 USERPROFILE，改個環境變數「預設」就換人了。
  const isDefault = id === folderId(join(home ?? userInfo().homedir, ".local", "state", "enil"));
  return isDefault ? ["\\\\.\\pipe\\enil-default", own] : [own];
}

function sha(s: string) { return createHash("sha256").update(s).digest("hex").slice(0, 32); }

/** 資料夾的識別碼，不存在就 undefined。少數檔案系統不給檔案編號（0），退回檔案系統回報的真實路徑。 */
function folderId(dir: string): string | undefined {
  const st = statSync(dir, { bigint: true, throwIfNoEntry: false });
  if (!st) return undefined;
  return st.ino ? `${st.dev.toString(16)}-${st.ino.toString(16)}` : sha(realpathSync.native(dir));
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
export const daemonAlive = (): Promise<boolean> => answers(sockPaths(STATE_DIR).at(-1)!); // 最後一個是資料夾自己的，誰開的都查得到

/** 有沒有人在聽。只有「確定沒人」的錯誤算沒有，其他的（例如沒有權限）照丟。 */
const answers = (sock: string) => new Promise<boolean>((resolve, reject) => {
  const probe = netConnect(sock);
  probe.on("connect", () => { probe.destroy(); resolve(true); });
  probe.on("error", (err: NodeJS.ErrnoException) => ["ECONNREFUSED", "ENOENT"].includes(err.code ?? "") ? resolve(false) : reject(err));
});

/**
 * 拿 file 這把鎖再做 run，最多等 waitMs，等不到就丟 busy。
 * 借 sqlite 的檔案鎖：node 沒有自己的，而且程式中斷時作業系統會自動放開，不會留下過期的鎖。鎖檔永遠是空的，不用刪。
 * 用到才載入 sqlite：daemon 也會載入這個檔，沒用到鎖的人不該因為 node 舊就開不起來。
 */
export async function withLock<T>(file: string, waitMs: number, busy: string, run: () => Promise<T>): Promise<T> {
  const { DatabaseSync } = await import("node:sqlite").catch(() => {
    throw new Error("這個指令要 Node 22.13 以上");
  });
  const lock = new DatabaseSync(file, { timeout: waitMs });
  try {
    try {
      lock.exec("BEGIN EXCLUSIVE");
    } catch (err) {
      if ((err as { errcode?: number }).errcode !== 5) throw err; // 5 = SQLITE_BUSY
      throw new Error(busy);
    }
    return await run();
  } finally {
    lock.close();
  }
}

/**
 * 開始聽 path，已經有人在聽就丟 code 為 EADDRINUSE 的錯。daemon 與開關加密的指令都靠這個互斥。
 * Windows 的 named pipe 本身就只給一個人。Unix 的 socket 是檔案，上次被強制結束會留下沒人聽的，
 * 要先確認沒人聽再刪掉重來 —— 這一段要鎖住，不然兩個程式都看到舊的，各刪各的，就會有兩個在聽。
 */
export async function listenAlone(server: Server, path: string): Promise<void> {
  const taken = () => Object.assign(new Error("已經有人在用這個資料夾"), { code: "EADDRINUSE" });
  const listen = () => new Promise<void>((resolve, reject) => {
    const fail = (err: NodeJS.ErrnoException) => reject(IS_WINDOWS && err.code === "EACCES" ? taken() : err);
    server.once("error", fail).listen(path, () => { server.off("error", fail); resolve(); });
  });
  try {
    return await listen();
  } catch (err) {
    if (IS_WINDOWS || (err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err;
  }
  const takeOver = async () => {
    if (await answers(path)) throw taken();
    rmSync(path, { force: true }); // 沒人在聽，是上次留下的
    await listen();
  };
  // 舊版 node 沒有 sqlite：照原本的做法，不上鎖。開加密的指令自己會要求新版，這裡不能讓沒開加密的人起不來
  if (!await import("node:sqlite").then(() => true, () => false)) return takeOver();
  await withLock(`${path}.lock`, 10_000, "另一個程式正在接手這個資料夾，等一下再試", takeOver);
}
