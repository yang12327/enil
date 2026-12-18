// 執行中的鑰匙：拿到了沒、加密開著沒。讀寫資料檔的地方只用 seal() 與 openText()，不必知道鑰匙從哪來。
//
// 沒開加密：兩個都原樣交回，也不會去碰系統保管處。
// 該有鑰匙卻沒有：兩個都丟 VaultError。絕不退回明文，也不能當成「沒有資料」。
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { anySealed, backupState, backupText, exportKey, scanSealed, stillNeeded } from "./vault-backup.js";
import { keyId, vaultOf, vaultsOf, type Purpose, type Vault } from "./vault-format.js";
import { inMemory, loadKey, oldOf, readVault, VaultError, withVaultLock, writeVault, type VaultConfig } from "./vault-store.js";

let cfg: VaultConfig | undefined;
let vault: Vault | undefined;
let key: Buffer | undefined;
/** 需要鑰匙卻還沒有的原因。 */
let why: VaultError | undefined;
let since: number | undefined;

// 載入時先看設定：忘了叫 openVault() 的程式會讀寫失敗，不會默默寫成明文。
try {
  cfg = readVault();
  if (cfg?.on) why = new VaultError("locked", "還在向保管處拿鑰匙");
} catch (err) {
  why = err as VaultError;
}
if (why) since = Date.now();

/** 沒有 vault.json、而且讀不了，所以不知道有沒有加密過的檔案。寫之前要再看一次，不能直接當成沒有。 */
let unsure = new Set<Purpose>();
const noConfig = () => new VaultError("missing", "這裡有加密過的資料，但沒有 vault.json，不知道鑰匙在哪。請用 vault-cli.ts import-key 從金鑰備份檔救回");

/** 沒開加密時，是不是還有加密過的內容。 */
function stillSealed(now: VaultConfig | undefined): boolean {
  const scan = scanSealed();
  const { unread } = scan;
  // 開過加密的：可能還有沒解回來的，等讀得到再說
  if (now && unread.size) throw new VaultError("locked", `不確定還有沒有加密過的資料，有檔案讀不了：${[...unread.values()][0].message}`);
  if (anySealed(scan)) return true;
  // 沒開過的：別的檔案照常用，只有讀不了的那個先不寫
  unsure = new Set(unread.keys());
  return false;
}

/**
 * 拿鑰匙，拿不到就回原因。已經拿到就什麼都不做，所以可以一直重試。
 * passphrase：store 是 passphrase 時由人輸入的。remember：解開後放一份在記憶體檔案，程式重開不用再輸入，重開機就沒了。
 */
export async function openVault({ passphrase, remember = true }: { passphrase?: string; remember?: boolean } = {}): Promise<VaultError | undefined> {
  if (shut) return why;
  if (vault && passphrase === undefined) return undefined;
  try {
    const now = readVault();
    // 關著也可能還有加密過的內容（例如只帶了存檔過來），有的話一樣要鑰匙
    if (!now?.on && !stillSealed(now)) {
      cfg = now;
      why = since = undefined;
      return undefined;
    }
    if (!now) throw noConfig();
    if (!vault) { // 載入後設定可能被別的指令換過：還沒拿到鑰匙之前，不能讓人以為沒開
      cfg = now;
      why ??= new VaultError("locked", "還在向保管處拿鑰匙");
      since ??= Date.now();
    }
    const fetch = async (c: VaultConfig) => passphrase === undefined && c.store === "passphrase" ? recall(now, c.kid) ?? await loadKey(c) : await loadKey(c, { passphrase });
    const got = await fetch(now);
    const oldCfg = oldOf(now); // 換鑰匙還沒做完
    let old: Buffer | undefined;
    if (oldCfg) {
      try {
        old = await fetch(oldCfg);
      } catch (err) {
        // 舊的確定拿不到、也沒有資料要靠它：用新的就夠了。暫時讀不到的要等，不能當成不需要
        const left = stillNeeded(oldCfg.kid);
        if (!(err instanceof VaultError) || err.code === "locked" || left !== 0) {
          const many = left === undefined ? "有檔案讀不了，不確定還有沒有資料" : `還有 ${left} 筆`;
          throw new VaultError(err instanceof VaultError ? err.code : "locked", `換鑰匙還沒做完，${many}要靠舊鑰匙（${oldCfg.kid}），舊鑰匙拿不到：${(err as Error).message}。` +
            "新鑰匙加密的資料只要舊鑰匙回來就讀得到；確定找不回來的話，有換鑰匙之前的金鑰備份可以救回舊的那幾筆，沒有就只能 reset");
        }
      }
    }
    if (shut) return why; // 等保管處的期間被鎖上了，拿到的不能留
    if (passphrase !== undefined) keepInMemory(now, remember ? [got, ...(old ? [old] : [])] : []);
    cfg = now;
    key = got;
    vault = vaultsOf(vaultOf(got), old && vaultOf(old));
    why = since = undefined;
    return undefined;
  } catch (err) {
    const failed = err instanceof VaultError ? err : new VaultError("locked", `鑰匙拿不到：${(err as Error).message}`);
    if (passphrase !== undefined) return failed; // 人打錯密碼，狀態還是原本那個
    if (vault) return undefined; // 等的期間另一次已經拿到了
    why = failed;
    since ??= Date.now();
    return failed;
  }
}

/** 該有鑰匙卻沒有就丟錯。 */
export function requireVault(): void {
  if (why) throw why;
}

/** 要寫進檔案的內容：開著就加密，沒開就原樣。 */
export function seal(purpose: Purpose, text: string): string {
  requireVault();
  if (unsure.has(purpose)) {
    const scan = scanSealed();
    const { unread } = scan;
    if (anySealed(scan)) throw noConfig();
    if (unread.has(purpose)) throw new VaultError("locked", `原本的檔案讀不了，不確定有沒有加密，所以不寫：${unread.get(purpose)!.message}`);
    unsure.delete(purpose);
  }
  return cfg?.on ? vault!.seal(purpose, text) : text;
}

/** 手上的鑰匙。沒開加密、也沒有加密過的內容時沒有。 */
export const holding = (): Vault | undefined => vault;

/** 重新向保管處拿一次，確定鑰匙真的存得住。用開機密碼的不再問一次，用手上這把：它就是從 vault.json 解開的。 */
export async function refetch(): Promise<Vault> {
  if (cfg!.store === "passphrase") return vaultOf(key!);
  if (!refetchLimit) return vaultOf(await loadKey(cfg!));
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new VaultError("locked", `保管處 ${refetchLimit! / 1000} 秒沒有回應`), { timeout: true })), refetchLimit);
  });
  try { return vaultOf(await Promise.race([loadKey(cfg!), late])); } finally { clearTimeout(timer); }
}

let refetchLimit: number | undefined;
/** daemon 補轉時重拿鑰匙最多等多久。指令有人在旁邊按同意，不設。 */
export const limitRefetch = (ms: number): void => { refetchLimit = ms; };

/** 匯出金鑰備份檔。daemon 開著時由它做：有些保管方式只有它拿得到鑰匙。 */
export async function exportHeld(file: string, passphrase: string): Promise<void> {
  requireVault();
  if (!key) throw new Error("加密沒有開著，daemon 手上沒有鑰匙。請停掉 daemon 再匯出");
  await exportKey(file, passphrase, cfg!, key);
  cfg = readVault();
}

/** 下載的備份等確認：編號 → 哪一把、哪一天、什麼時候失效。只能用一次。計時器只是清記憶體，失效看 until。 */
const awaiting = new Map<string, { id: string; kid: string; at: string; until: number; timer: NodeJS.Timeout }>();
const confirmKeep = () => Number(process.env.ENIL_TEST_EXPORT_KEY_MS) || 10 * 60_000;

/** 給網頁下載的金鑰備份：內容與確認編號。收到完整檔案後要用 confirmExport 回報，才算備份過。 */
export async function exportForDownload(passphrase: string): Promise<{ content: string; confirm: string }> {
  requireVault();
  if (!key) throw new Error("加密沒有開著，daemon 手上沒有鑰匙");
  const { text, created } = await backupText(passphrase, cfg!, key);
  const confirm = randomUUID();
  const timer = setTimeout(() => awaiting.delete(confirm), confirmKeep());
  timer.unref();
  awaiting.set(confirm, { id: cfg!.id, kid: cfg!.kid, at: created, until: Date.now() + confirmKeep(), timer });
  return { content: text, confirm };
}

/** 網頁說檔案已經完整存下來了：記進 vault.json。編號用過、逾時、或鑰匙已經換掉都不記。 */
export async function confirmExport(confirm: string): Promise<void> {
  const got = awaiting.get(confirm);
  awaiting.delete(confirm);
  if (got) clearTimeout(got.timer);
  // 事件迴圈忙的時候計時器會晚到，不能只靠它
  if (!got || Date.now() > got.until) throw new Error("這個確認編號不對、已經用過或過期了，請重新匯出");
  await withVaultLock(async () => {
    const now = readVault();
    if (now?.id !== got.id || now.kid !== got.kid) throw new Error("鑰匙在匯出之後換過了，這份備份不算數，請重新匯出");
    // 同一把先後下載好幾份、回報順序顛倒時，留較新的日期
    if (now.backup?.kid === got.kid && now.backup.at >= got.at) return;
    writeVault({ ...now, backup: { kid: got.kid, at: got.at } });
  });
  cfg = readVault();
}

export const isSealed = (text: string): boolean => /^enil\d+\./.test(text);

/** 從檔案讀到的內容：加密過的解開，明文原樣（中途開過、關過的檔會混在一起）。 */
export function openText(purpose: Purpose, text: string): string {
  if (!isSealed(text)) return text;
  requireVault();
  if (!vault) throw new VaultError("locked", "有加密過的內容，但還沒有鑰匙");
  return vault.open(purpose, text);
}

export interface VaultState {
  status: "off" | "ok" | VaultError["code"];
  /** 從什麼時候開始等鑰匙 */
  since?: number;
  error?: string;
  backup?: ReturnType<typeof backupState>;
}

export function vaultState(): VaultState {
  if (why) return { status: why.code, since, error: why.message + (why.code === "need-passphrase" ? "，請在這台電腦執行 npx tsx vault-cli.ts unlock" : "") };
  return cfg?.on ? { status: "ok", backup: backupState(cfg) } : { status: "off" };
}

// ------------------------------------------------------------------ 記憶體檔案

/** 記憶體檔案系統裡只有自己進得去的資料夾，關機就消失。沒有就是 undefined（Windows、macOS、沒掛 tmpfs 的容器）。 */
function memoryDir(): string | undefined {
  if (process.platform !== "linux") return undefined;
  const uid = process.getuid!();
  for (const base of [process.env.XDG_RUNTIME_DIR, `/run/user/${uid}`]) {
    try {
      const st = base ? statSync(base) : undefined;
      if (!st || st.uid !== uid || (st.mode & 0o077) || !inMemory(base!)) continue;
      const dir = join(base!, "enil");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
      return dir;
    } catch { /* 沒有這個資料夾，或不能用 */ }
  }
}

/** 這個帳號在記憶體檔案系統裡的檔案。名稱用 vault.json 的 id，同一台有好幾個帳號也不會撞。 */
export function memoryFile(name: string): string | undefined {
  const dir = cfg && memoryDir();
  return dir && join(dir, `${cfg!.id}-${name}`);
}

const keyFile = (c: VaultConfig) => {
  const dir = memoryDir();
  return dir && join(dir, `${c.id}-key`);
};

/** 留一份鑰匙在記憶體檔案（換鑰匙做到一半時兩把），keys 是空的就是不要留。 */
function keepInMemory(c: VaultConfig, keys: Buffer[]): void {
  const file = keyFile(c);
  if (!file) return;
  rmSync(file, { force: true });
  if (keys.length) writeFileSync(file, keys.map((k) => k.toString("base64")).join("\n"), { mode: 0o600, flag: "wx" });
}

function recall(c: VaultConfig, kid: string): Buffer | undefined {
  try {
    return readFileSync(keyFile(c)!, "utf8").split("\n").map((t) => Buffer.from(t, "base64")).find((k) => keyId(k) === kid);
  } catch {
    return undefined; // 沒留過，或重開機了
  }
}

/** 記憶體檔案裡留的那一把（kid），沒有就 undefined。檔名跟著 c.id。 */
export const memoryKey = (c: VaultConfig, kid: string): Buffer | undefined => recall(c, kid);

/** 刪掉這個 id 留在記憶體檔案系統的鑰匙與 state.json（上鎖、換鑰匙之後）。 */
export function forget(id: string): void {
  const dir = memoryDir();
  for (const name of ["key", "state.json"]) if (dir) rmSync(join(dir, `${id}-${name}`), { force: true });
}

let shut = false;
/**
 * 清掉手上的鑰匙，之後要再 unlock。只有開機密碼保管的才有意義：別的保管方式 daemon 會自己再拿回來。
 * 之後這個程式不再拿鑰匙（晚到的解鎖結果也不留），要重新啟動。換鑰匙做到一半時新舊兩個 id 都清。
 */
export function lockVault(c: VaultConfig | undefined = cfg): void {
  if (c?.store !== "passphrase") throw new Error("這台不是用開機密碼保管鑰匙，daemon 會自己再拿回來，lock 沒有用");
  if (!c.on && !anySealed(scanSealed())) throw new Error("加密已經關了，也沒有加密過的資料，lock 沒有用");
  shut = true;
  for (const id of [c.id, c.old?.id]) if (id) forget(id);
  vault = key = undefined;
  why = new VaultError("need-passphrase", "已經鎖上");
  since = Date.now();
}

/** 解鎖過的鑰匙有沒有留著：daemon 重開要不要再輸入密碼。 */
export const remembered = (): boolean => Boolean(cfg && recall(cfg, cfg.kid));
