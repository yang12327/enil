// 主鑰放在哪裡：四種來源，只用選定的那一種。
//
// 拿不到就丟 VaultError 說明原因 —— 這裡絕不換成別的來源，也絕不產生新鑰匙。默默換一把，
// 等於丟掉全部的存檔。錯誤訊息會進 log，不能帶鑰匙或密碼。
import { execFile, execFileSync } from "node:child_process";
import { closeSync, existsSync, fstatSync, openSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { IS_WINDOWS, STATE_DIR } from "./paths.js";
import { keyId, unwrapKey, wrapKey, type Wrapped } from "./vault-format.js";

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
}

export interface StoreOpts {
  passphrase?: string;
  /** 鑰匙檔跟資料在同一顆硬碟也接受（硬碟被拿走就擋不住） */
  acceptSameDisk?: boolean;
}

/** missing＝保管處說沒有；locked＝打不開，可能晚點就好；need-passphrase＝要人輸入密碼，或輸入錯了。 */
export class VaultError extends Error {
  constructor(readonly code: "missing" | "locked" | "need-passphrase", message: string) { super(message); }
}
const reason = (err: unknown) => (err as Error)?.message ?? String(err);

// 交給外面保管時一律是 base64 的一行文字。
const encode = (key: Buffer) => key.toString("base64");
function decode(text: string, from: string): Buffer {
  const key = Buffer.from(text.trim(), "base64");
  if (key.length !== 32 || encode(key) !== text.trim()) throw new VaultError("locked", `${from}裡的不是 enil 的鑰匙`);
  return key;
}

// ------------------------------------------------------------------ keyring

async function keyringEntry(id: string) {
  try {
    const { AsyncEntry } = await import("@napi-rs/keyring"); // 選用套件，用到才載入
    // Linux 一定要指定：預設會退到核心的 keyutils，那是暫存的，重開機鑰匙就沒了。
    return new AsyncEntry("enil", id, { linux: { store: "secret-service" } });
  } catch (err) {
    throw new VaultError("locked", `系統保管處不能用：${reason(err)}`);
  }
}

async function keyringGet(id: string): Promise<string | null> {
  const entry = await keyringEntry(id);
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
    const p = execFile("systemd-creds", args, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      reject(new VaultError("locked", `systemd-creds ${args[0]} 失敗：${stderr.trim() || err.code}`));
    });
    p.stdin?.on("error", () => { /* 指令先結束了，原因在上面 */ });
    p.stdin?.end(input);
  });
}

// ------------------------------------------------------------------ file

/** 這個路徑的資料實際在哪幾顆硬碟。查不出來（不是 Linux、記憶體檔案系統、網路磁碟）就是空的。 */
function disksOf(path: string): string[] {
  const run = (cmd: string, ...args: string[]) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  try {
    const source = run("findmnt", "-no", "SOURCE", "--target", path).trim().replace(/\[.*\]$/, ""); // btrfs、掛進來的目錄會帶 [路徑]
    if (!source.startsWith("/dev/")) return [];
    return run("lsblk", "-nsro", "NAME,TYPE", source).split("\n").filter((l) => l.endsWith(" disk")).map((l) => l.split(" ")[0]);
  } catch {
    return [];
  }
}
function sameDisk(a: string, b: string): boolean {
  if (statSync(a).dev === statSync(b).dev) return true;
  const other = disksOf(b);
  return disksOf(a).some((d) => other.includes(d));
}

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
    throw new VaultError((err as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "locked", `鑰匙檔讀不了：${reason(err)}`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new VaultError("locked", `鑰匙檔不是一般檔案：${path}`);
    // systemd 用 ACL 只授權給服務的帳號，權限位元看起來是 0440，所以它給的允許群組那一位可讀。
    const tooOpen = st.mode & (ENIL_KEY_FILE ? 0o077 : 0o037);
    if (tooOpen) throw new VaultError("locked", `鑰匙檔的權限太寬，別人也讀得到：${path}（請改成 0600）`);
    if (!acceptSameDisk && sameDisk(path, STATE_DIR)) {
      throw new VaultError("locked", `鑰匙檔跟資料在同一顆硬碟，硬碟被拿走就擋不住：${path}`);
    }
    return decode(readFileSync(fd, "utf8"), "鑰匙檔");
  } finally {
    closeSync(fd);
  }
}

// ------------------------------------------------------------------ 存取

const bindOf = (id: string, kid: string) => `enil-vault 1 ${id} ${kid}`;

/** 向選定的來源拿鑰匙，並核對編號。 */
export async function loadKey(cfg: VaultConfig, opts: StoreOpts = {}): Promise<Buffer> {
  const key = await fetchKey(cfg, opts);
  if (keyId(key) !== cfg.kid) throw new VaultError("missing", `拿到的是另一把鑰匙（${keyId(key)}，要的是 ${cfg.kid}）`);
  return key;
}

async function fetchKey({ store, id, kid, wrapped }: VaultConfig, opts: StoreOpts): Promise<Buffer> {
  switch (store) {
    case "keyring": {
      const text = await keyringGet(id);
      if (text === null) throw new VaultError("missing", "系統保管處裡沒有 enil 的鑰匙");
      return decode(text, "系統保管處");
    }
    case "systemd": {
      if (!existsSync(credFile(id))) throw new VaultError("missing", `找不到 systemd 保管的鑰匙：${credFile(id)}`);
      return decode(await systemdCreds(["decrypt", "--user", "--name=enil-key", credFile(id), "-"]), "systemd 保管處");
    }
    case "file":
      return readKeyFile(opts);
    case "passphrase": {
      if (!wrapped) throw new VaultError("missing", "vault.json 裡沒有用密碼包住的鑰匙");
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
  const cfg: VaultConfig = { v: 1, id, kid: keyId(key), store, on: false };
  if (store === "keyring") {
    if (await keyringGet(id) !== null) throw new VaultError("locked", "系統保管處已經有同名的鑰匙，不覆蓋");
    try {
      await (await keyringEntry(id)).setPassword(encode(key));
    } catch (err) {
      throw new VaultError("locked", `系統保管處存不進去：${reason(err)}`);
    }
  } else if (store === "systemd") {
    const sealed = await systemdCreds(["encrypt", "--user", "--name=enil-key", "-", "-"], encode(key));
    writeFileSync(credFile(id), sealed, { mode: 0o600, flag: "wx" });
  } else {
    if (opts.passphrase === undefined) throw new VaultError("need-passphrase", "要輸入密碼");
    cfg.wrapped = await wrapKey(opts.passphrase, key, bindOf(id, cfg.kid));
  }
  await loadKey(cfg, opts); // 編號對得上就是同一把
  return cfg;
}

// ------------------------------------------------------------------ 選哪一種

export interface HostFacts {
  platform: string;
  /** 桌面的保管處有回應 */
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

export async function probeHost(): Promise<HostFacts> {
  const run = (cmd: string, ...args: string[]) => {
    try { return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }); } catch { return undefined; }
  };
  const linux = process.platform === "linux";
  return {
    platform: process.platform,
    secretService: linux && await keyringGet("probe").then(() => true, () => false),
    linger: linux && existsSync(`/var/lib/systemd/linger/${userInfo().username}`),
    systemd: linux ? Number(/^systemd (\d+)/.exec(run("systemctl", "--version") ?? "")?.[1]) || undefined : undefined,
    userCreds: linux && existsSync("/run/systemd/io.systemd.Credentials"),
    tpm: linux && run("systemd-creds", "has-tpm2") !== undefined, // 完整可用才會 exit 0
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
