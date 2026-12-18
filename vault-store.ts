// 主鑰放在哪裡：四種來源，只用選定的那一種。
//
// 拿不到就丟 VaultError 說明原因 —— 這裡絕不換成別的來源，也絕不產生新鑰匙。默默換一把，
// 等於丟掉全部的存檔。錯誤訊息會進 log，不能帶鑰匙或密碼。
import { execFile, execFileSync } from "node:child_process";
import { closeSync, existsSync, fstatSync, linkSync, openSync, readFileSync, realpathSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { userInfo } from "node:os";
import { join } from "node:path";
import { IS_WINDOWS, replaceFile, STATE_DIR, withLock } from "./paths.js";
import { checkWrapped, keyId, unwrapKey, wrapKey, type Wrapped } from "./vault-format.js";

export const STORES = ["keyring", "systemd", "file", "passphrase"] as const;
export type StoreName = (typeof STORES)[number];

/** vault.json 的內容，沒有明文秘密。 */
export interface VaultConfig {
  v: 1;
  /** 在保管處的名稱。不用路徑，狀態目錄搬家後才找得到。 */
  id: string;
  /** 目前鑰匙的編號 */
  kid: string;
  store: StoreName;
  on: boolean;
  /** passphrase 才有：用密碼包住的主鑰 */
  wrapped?: Wrapped;
  /** 最近一次匯出金鑰備份檔的是哪一把、什麼時候 */
  backup?: { kid: string; at: string };
  /** 同意過鑰匙檔跟資料在同一顆硬碟（file 才有） */
  acceptSameDisk?: true;
  /** 明文備份是哪次開機留的（vault-migrate.ts） */
  plainBoot?: string;
  /** 換鑰匙（rotate）還沒做完：舊的那把，跟目前這把放在同一種保管處 */
  old?: { id: string; kid: string; wrapped?: Wrapped };
  /** 換掉的鑰匙編號，舊的金鑰備份拿來時才說得出原因 */
  retired?: string[];
  /** 保管處裡等著刪的舊鑰匙（換保管方式、換鑰匙之後）。刪掉才拿掉 */
  drop?: { store: StoreName; id: string; from: "rotate" | "move" }[];
}

export interface StoreOpts {
  passphrase?: string;
  /** 鑰匙檔跟資料在同一顆硬碟，或查不出來，也接受（硬碟被拿走就擋不住） */
  acceptSameDisk?: boolean;
}

/** missing＝保管處說沒有；locked＝打不開，可能晚點就好；need-passphrase＝要人輸入密碼，或輸入錯了。 */
export class VaultError extends Error {
  constructor(readonly code: "missing" | "locked" | "need-passphrase", message: string) { super(message); }
}
const reason = (err: unknown) => (err as Error)?.message ?? String(err);
const codeOf = (err: unknown) => (err as NodeJS.ErrnoException)?.code;

/** 外部指令最多等多久。SIGKILL：卡住的程式不一定理會一般的結束訊號。 */
const LIMIT = { timeout: 10_000, killSignal: "SIGKILL" } as const;
/** 跑一個查詢用的指令，失敗、沒有這個指令、等太久都是 undefined。 */
function query(cmd: string, ...args: string[]): string | undefined {
  try {
    return execFileSync(cmd, args, { ...LIMIT, cwd: import.meta.dirname, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return undefined;
  }
}

// 交給外面保管時一律是 base64 的一行文字。
const encode = (key: Buffer) => key.toString("base64");
function decode(text: string, from: string): Buffer {
  const key = Buffer.from(text.trim(), "base64");
  if (key.length !== 32 || encode(key) !== text.trim()) throw new VaultError("locked", `${from}裡的不是 enil 的鑰匙`);
  return key;
}

// ------------------------------------------------------------------ keyring

const KEYRING_OPTS = { linux: { store: "secret-service" } } as const;

async function keyringEntry(id: string) {
  try {
    const { AsyncEntry } = await import("@napi-rs/keyring"); // 選用套件，用到才載入
    // Linux 一定要指定：預設會退到核心的 keyutils，那是暫存的，重開機鑰匙就沒了。
    return new AsyncEntry("enil", id, KEYRING_OPTS);
  } catch (err) {
    throw new VaultError("locked", `系統保管處不能用：${reason(err)}`);
  }
}

/** 桌面的保管處鎖著時，這裡會等人解鎖，不設期限。 */
async function keyringGet(entry: Awaited<ReturnType<typeof keyringEntry>>): Promise<string | null> {
  try {
    return await entry.getPassword();
  } catch (err) {
    throw new VaultError("locked", `系統保管處打不開：${reason(err)}`);
  }
}

// ------------------------------------------------------------------ systemd

const credFile = (id: string) => join(STATE_DIR, `key-${id}.cred`);

/** 鑰匙走 stdin／stdout，不放在參數裡（別的使用者看得到程序清單）。 */
function systemdCreds(args: string[], input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = execFile("systemd-creds", args, LIMIT, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      const why = err.killed ? `${LIMIT.timeout / 1000} 秒沒有回應` : stderr.trim() || err.code;
      // 暫時的與永久的錯誤長得一樣，分不出來，所以兩種都講
      const hint = args[0] === "decrypt" ? "。可能只是還沒準備好，晚點會好；如果換過主機板、清過 TPM、重灌或改過使用者名稱，就要用金鑰備份檔救回（vault-cli.ts import-key）" : "";
      reject(new VaultError("locked", `systemd-creds ${args[0]} 失敗：${why}${hint}`));
    });
    p.stdin?.on("error", () => { /* 指令先結束了，原因在上面 */ });
    p.stdin?.end(input);
  });
}

function readCred(id: string): string {
  try {
    return readFileSync(credFile(id), "utf8");
  } catch (err) {
    if (codeOf(err) === "ENOENT") throw new VaultError("missing", `找不到 systemd 保管的鑰匙：${credFile(id)}`);
    throw new VaultError("locked", `systemd 保管的鑰匙讀不了：${reason(err)}`);
  }
}

/** 先寫好暫存檔再放到正式位置：寫到一半失敗不留殘檔，已經有的也不會被蓋掉（link 遇到同名會失敗）。 */
function writeCred(id: string, sealed: string): void {
  // 名稱要隨機：上次 link 完還沒刪就中斷的話，舊暫存檔跟正式檔是同一份，重用那個名稱會寫壞正式檔。
  const tmp = `${credFile(id)}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, sealed, { mode: 0o600, flag: "wx", flush: true });
    linkSync(tmp, credFile(id));
  } catch (err) {
    throw new VaultError("locked", codeOf(err) === "EEXIST" ? `已經有同名的鑰匙，不覆蓋：${credFile(id)}` : `systemd 保管的鑰匙寫不進去：${reason(err)}`);
  } finally {
    rmSync(tmp, { force: true });
  }
}

// ------------------------------------------------------------------ file

/** 這個路徑的資料實際在哪幾顆硬碟。查不出來（不是 Linux、網路磁碟、容器的儲存層）就是空的。 */
function disksOf(path: string): string[] {
  const source = query("findmnt", "-no", "SOURCE", "--target", path)?.trim().replace(/\[.*\]$/, ""); // btrfs、掛進來的目錄會帶 [路徑]
  if (!source?.startsWith("/dev/")) return [];
  return (query("lsblk", "-nsro", "NAME,TYPE", source) ?? "").split("\n").filter((l) => l.endsWith(" disk")).map((l) => l.split(" ")[0]);
}
/** 記憶體檔案系統（tmpfs、ramfs），關機就沒了。 */
export const inMemory = (path: string) => process.platform === "linux" && [0x01021994, 0x858458f6].includes(statfsSync(path).type >>> 0);

/** 兩個路徑是不是在同一顆硬碟。查不出來要講，不能當成不同顆。 */
export function diskRelation(a: string, b: string): "same" | "different" | "unknown" {
  if (statSync(a).dev === statSync(b).dev) return "same";
  if (inMemory(a) || inMemory(b)) return "different";
  const [x, y] = [disksOf(a), disksOf(b)];
  if (!x.length || !y.length) return "unknown";
  return x.some((d) => y.includes(d)) ? "same" : "different";
}

/**
 * 鑰匙檔的權限是不是太寬。systemd 的系統服務用 ACL 只授權給服務的帳號，權限位元看起來是 0440，所以允許群組可讀。
 * 只認 /run/credentials：那裡只有 root 能建東西，別人把環境變數指到自己的資料夾不算數。realPath 要先解開捷徑與 ..。
 */
export const tooOpen = (realPath: string, mode: number): boolean =>
  (mode & (realPath.startsWith("/run/credentials/") ? 0o037 : 0o077)) !== 0;

/** 由外面交進來的鑰匙檔：ENIL_KEY_FILE，沒設就看 systemd 給的 $CREDENTIALS_DIRECTORY/enil-key。 */
export function readKeyFile({ acceptSameDisk }: StoreOpts = {}): Buffer {
  const { ENIL_KEY_FILE, CREDENTIALS_DIRECTORY } = process.env;
  const path = ENIL_KEY_FILE || (CREDENTIALS_DIRECTORY && join(CREDENTIALS_DIRECTORY, "enil-key"));
  if (!path) throw new VaultError("missing", "沒有指定鑰匙檔（ENIL_KEY_FILE，或 systemd 的 $CREDENTIALS_DIRECTORY）");
  if (IS_WINDOWS) throw new VaultError("locked", "Windows 上查不出鑰匙檔有誰讀得到，請改用 keyring 或 passphrase");
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (err) {
    throw new VaultError(codeOf(err) === "ENOENT" ? "missing" : "locked", `鑰匙檔讀不了：${reason(err)}`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new VaultError("locked", `鑰匙檔不是一般檔案：${path}`);
    if (tooOpen(realpathSync(path), st.mode)) throw new VaultError("locked", `鑰匙檔的權限太寬，別人也讀得到：${path}（請改成 0600）`);
    const disk = acceptSameDisk ? "different" : diskRelation(path, STATE_DIR);
    if (disk === "same") throw new VaultError("locked", `鑰匙檔跟資料在同一顆硬碟，硬碟被拿走就擋不住：${path}`);
    if (disk === "unknown") throw new VaultError("locked", `查不出鑰匙檔跟資料是不是在同一顆硬碟，是的話硬碟被拿走就擋不住：${path}`);
    return decode(readFileSync(fd, "utf8"), "鑰匙檔");
  } finally {
    closeSync(fd);
  }
}

// ------------------------------------------------------------------ 存取

const VAULT_FILE = join(STATE_DIR, "vault.json");

function checkVersion(cfg: VaultConfig): void {
  if (!Number.isInteger(cfg?.v)) throw new VaultError("locked", "vault.json 壞了：格式不對，或內容不完整");
  if (cfg.v !== 1) throw new VaultError("locked", "不認得的 vault.json 版本，請更新 enil");
}

/** 沒有這個檔就是沒開過加密。有卻讀不懂要丟錯，不能當成沒有。訊息不帶檔案內容。 */
export function readVault(): VaultConfig | undefined {
  let cfg: VaultConfig;
  try {
    cfg = JSON.parse(readFileSync(VAULT_FILE, "utf8"));
  } catch (err) {
    if (codeOf(err) === "ENOENT") return undefined;
    throw new VaultError("locked", err instanceof SyntaxError ? "vault.json 壞了：格式不對，或內容不完整" : `vault.json 讀不了（${codeOf(err)}）`);
  }
  checkVersion(cfg);
  return cfg;
}

export function writeVault(cfg: VaultConfig): void {
  const tmp = `${VAULT_FILE}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600, flag: "wx", flush: true });
    replaceFile(tmp, VAULT_FILE);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** 改 vault.json 的程式都要拿這把鎖，而且在鎖裡面重讀設定再改。別的視窗正在改就直接丟錯，不等。 */
export const withVaultLock = <T>(run: () => Promise<T>): Promise<T> =>
  withLock(join(STATE_DIR, "vault.lock"), 0, "另一個視窗正在改鑰匙的設定，等它做完再試一次", run);

/** 改 vault.json 的一部分：上鎖、重讀、只換 change 給的。 */
export const updateVault = (change: (now: VaultConfig) => VaultConfig): Promise<void> => withVaultLock(async () => {
  const now = readVault();
  if (!now) throw new Error("vault.json 不見了");
  writeVault(change(now));
});

const bindOf = (id: string, kid: string) => `enil-vault 1 ${id} ${kid}`;

/** 換鑰匙做到一半時，舊的那把的設定。 */
export const oldOf = (cfg: VaultConfig): VaultConfig | undefined => cfg.old && { ...cfg, ...cfg.old, wrapped: cfg.old.wrapped };

/** 刪掉保管處裡的一把。本來就沒有不算錯。開機密碼與鑰匙檔不在保管處，沒有東西要刪。 */
export async function dropKey(store: StoreName, id: string): Promise<void> {
  if (store === "keyring") {
    try {
      await (await keyringEntry(id)).deletePassword();
    } catch (err) {
      throw new VaultError("locked", `系統保管處裡的舊鑰匙刪不掉：${reason(err)}`);
    }
  } else if (store === "systemd") rmSync(credFile(id), { force: true });
}

/** 向選定的來源拿鑰匙，並核對編號。 */
export async function loadKey(cfg: VaultConfig, opts: StoreOpts = {}): Promise<Buffer> {
  checkVersion(cfg);
  const key = await fetchKey(cfg, opts);
  const kid = keyId(key);
  if (kid !== cfg.kid) throw new VaultError("missing", `拿到的是另一把鑰匙（${kid}，要的是 ${cfg.kid}）`);
  return key;
}

/** 不用人輸入密碼就拿得到鑰匙回 undefined，否則是原因：missing 沒有了、locked 現在讀不到、need-passphrase 要密碼。 */
export const whyNoKey = (cfg: VaultConfig): Promise<VaultError | undefined> => loadKey(cfg).then(() => undefined, (err) => {
  if (err instanceof VaultError) return err;
  throw err;
});

async function fetchKey({ store, id, kid, wrapped, acceptSameDisk }: VaultConfig, opts: StoreOpts): Promise<Buffer> {
  switch (store) {
    case "keyring": {
      const text = await keyringGet(await keyringEntry(id));
      if (text === null) throw new VaultError("missing", "系統保管處裡沒有 enil 的鑰匙");
      return decode(text, "系統保管處");
    }
    case "systemd":
      return decode(await systemdCreds(["decrypt", "--user", "--name=enil-key", "-", "-"], readCred(id)), "systemd 保管處");
    case "file":
      return readKeyFile({ acceptSameDisk: acceptSameDisk || opts.acceptSameDisk });
    case "passphrase": {
      if (!wrapped) throw new VaultError("missing", "vault.json 裡沒有用密碼包住的鑰匙");
      try {
        checkWrapped(wrapped);
      } catch (err) {
        throw new VaultError("locked", `vault.json 裡用密碼包住的鑰匙：${reason(err)}`);
      }
      if (opts.passphrase === undefined) throw new VaultError("need-passphrase", "要輸入密碼");
      try {
        return await unwrapKey(opts.passphrase, wrapped, bindOf(id, kid));
      } catch (err) {
        throw new VaultError("need-passphrase", reason(err));
      }
    }
    default:
      throw new VaultError("locked", `不認得的鑰匙來源：${store}`);
  }
}

/**
 * 把鑰匙交給選定的來源，再拿出來核對一次，成功才回傳 vault.json 的內容（on 由呼叫端打開）。
 * 同一個 id 已經有東西就拒絕，不蓋掉。file 是外面交進來的，不由 enil 寫，用 readKeyFile。
 */
export async function saveKey(store: Exclude<StoreName, "file">, id: string, key: Buffer, opts: StoreOpts = {}): Promise<VaultConfig> {
  if (key.length !== 32) throw new Error("鑰匙長度不對");
  const cfg: VaultConfig = { v: 1, id, kid: keyId(key), store, on: false };
  if (store === "keyring") {
    const entry = await keyringEntry(id);
    if (await keyringGet(entry) !== null) throw new VaultError("locked", "系統保管處已經有同名的鑰匙，不覆蓋");
    try {
      await entry.setPassword(encode(key));
    } catch (err) {
      throw new VaultError("locked", `系統保管處存不進去：${reason(err)}`);
    }
  } else if (store === "systemd") {
    writeCred(id, await systemdCreds(["encrypt", "--user", "--name=enil-key", "-", "-"], encode(key)));
  } else {
    if (opts.passphrase === undefined) throw new VaultError("need-passphrase", "要輸入密碼");
    cfg.wrapped = await wrapKey(opts.passphrase, key, bindOf(id, cfg.kid));
  }
  try {
    if (!(await loadKey(cfg, opts)).equals(key)) throw new VaultError("locked", "讀回來的不是同一把");
  } catch (err) {
    if (store === "passphrase") throw err; // 只在 cfg 裡，沒有寫到外面
    throw new VaultError((err as VaultError).code ?? "locked", `鑰匙已經寫入 ${store}（id ${id}），但還沒驗證成功：${reason(err)}`);
  }
  return cfg;
}

// ------------------------------------------------------------------ 選哪一種

export interface HostFacts {
  platform: string;
  /** 桌面的保管處有回應（開了 linger 就不問，一律 false） */
  secretService: boolean;
  /** 開了 linger：開機就啟動，那時還沒有人解鎖桌面的保管處 */
  linger: boolean;
  /** systemd 版本，沒有就 undefined */
  systemd?: number;
  /** 一般使用者可以請 systemd 加解密 */
  userCreds: boolean;
  tpm: boolean;
  /** 已經有外面交進來的鑰匙檔 */
  keyFile: boolean;
}

export function probeHost(): HostFacts {
  const linux = process.platform === "linux";
  const linger = linux && existsSync(`/var/lib/systemd/linger/${userInfo().username}`);
  // 另開程序問，卡住才能真的停掉。開了 linger 就不會用桌面的保管處，不必問。
  const ask = `new (require("@napi-rs/keyring").Entry)("enil", "probe", ${JSON.stringify(KEYRING_OPTS)}).getPassword()`;
  return {
    platform: process.platform,
    secretService: linux && !linger && query(process.execPath, "-e", ask) !== undefined,
    linger,
    systemd: linux ? Number(/^systemd (\d+)/.exec(query("systemctl", "--version") ?? "")?.[1]) || undefined : undefined,
    userCreds: linux && existsSync("/run/systemd/io.systemd.Credentials"),
    tpm: linux && query("systemd-creds", "has-tpm2") !== undefined, // 完整可用才會 exit 0
    keyFile: Boolean(process.env.ENIL_KEY_FILE || process.env.CREDENTIALS_DIRECTORY),
  };
}

/** 這台建議用哪一種，以及要給人看的說明：擋不住什麼要講清楚，不能只說「已加密」。由人確認，不自己決定。 */
export function recommend(f: HostFacts): { store: StoreName; text: string } {
  if (f.platform === "win32" || f.platform === "darwin") {
    return { store: "keyring", text: `用系統保管處（${f.platform === "win32" ? "Windows 認證管理員" : "macOS 鑰匙圈"}）。` };
  }
  if (f.secretService && !f.linger) return { store: "keyring", text: "用桌面的保管處（Secret Service），要登入桌面才會解鎖。" };
  if ((f.systemd ?? 0) >= 256 && f.userCreds) {
    return {
      store: "systemd",
      text: "由 systemd 保管，開機會自己解開。有 root 權限的人，或整台被搬走，都擋不住。\n" +
        (f.tpm ? "這台有 TPM：只有硬碟被拿走時擋得住。" : "這台沒有 TPM：硬碟被拿走時擋不住，解鎖用的鑰匙就在同一顆硬碟。"),
    };
  }
  const passphrase = "passphrase：每次開機由人輸入密碼。不能無人開機，但整台被搬走也擋得住。";
  if (f.systemd !== undefined && f.systemd >= 250 && f.systemd < 256) {
    return {
      store: "file",
      text: `systemd ${f.systemd} 太舊，一般使用者不能請它保管鑰匙（要 256 以上）。可以選：\n` +
        "file：改用系統服務，由 systemd 解開後交給 enil（LoadCredentialEncrypted）。安裝要 sudo。\n" + passphrase,
    };
  }
  const old = f.systemd !== undefined && f.systemd < 250 ? `systemd ${f.systemd} 太舊，沒有加密憑證的功能。\n` : "";
  return { store: "passphrase", text: old + passphrase + (f.keyFile ? "\nfile：這台已經有外面交進來的鑰匙檔，也可以用它。" : "") };
}

/** --store 給的值。沒給而且沒有終端機可以問人時停住，不自己選；有終端機就回 undefined，由呼叫端問人。 */
export function storeFrom(flag: string | undefined, interactive: boolean): StoreName | undefined {
  if (flag === undefined) {
    if (interactive) return undefined;
    throw new Error(`沒有終端機可以確認，要用 --store 指定鑰匙放哪裡（${STORES.join("、")}）`);
  }
  const store = STORES.find((s) => s === flag);
  if (!store) throw new Error(`不認得的 --store：${flag}（可以用 ${STORES.join("、")}）`);
  return store;
}
