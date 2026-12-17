// 金鑰備份檔（.enilkey）：主鑰用自訂密碼鎖起來，檔案加密碼兩樣都有才打得開。
// 指令在 vault-cli.ts。錯誤訊息不能帶鑰匙或密碼。
import { randomUUID } from "node:crypto";
import { closeSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ARCHIVE_FILE, STATE_DIR, STORAGE_FILE } from "./paths.js";
import { checkWrapped, keyId, unwrapKey, vaultOf, wrapKey, type Purpose, type Wrapped } from "./vault-format.js";
import { loadKey, readVault, saveKey, writeVault, type StoreName, type StoreOpts, type VaultConfig } from "./vault-store.js";

/** 備份檔的內容。box 以外的欄位都綁進驗證，改了就打不開。 */
export interface Backup extends Wrapped {
  format: "enil-key-backup";
  v: 1;
  /** vault.json 的 id：認得出是哪一台的資料 */
  vault: string;
  /** 裡面有哪幾把。現在一定只有一把 */
  kids: string[];
  created: string;
}
const bindOf = (b: Omit<Backup, "kdf" | "box">) => JSON.stringify([b.format, b.v, b.vault, b.kids, b.created]);

export async function makeBackup(passphrase: string, key: Buffer, vault: string): Promise<string> {
  const head = { format: "enil-key-backup", v: 1, vault, kids: [keyId(key)], created: new Date().toISOString() } as const;
  return JSON.stringify({ ...head, ...await wrapKey(passphrase, key, bindOf({ ...head, kids: [...head.kids] })) }, null, 2) + "\n";
}

/** 讀檔並檢查格式，還不需要密碼。 */
export function readBackup(file: string): Backup {
  if (statSync(file).size > 4096) throw new Error("這不是 enil 的金鑰備份檔：檔案太大");
  let b: Backup;
  try {
    b = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    if (err instanceof SyntaxError) throw new Error("這不是 enil 的金鑰備份檔，或檔案不完整");
    throw err;
  }
  if (b?.format !== "enil-key-backup") throw new Error("這不是 enil 的金鑰備份檔");
  if (b.v !== 1 || b.kids?.length !== 1) throw new Error("這是新版的金鑰備份檔，請更新 enil");
  checkWrapped(b);
  return b;
}

export async function openBackup(b: Backup, passphrase: string): Promise<Buffer> {
  const key = await unwrapKey(passphrase, b, bindOf(b));
  if (keyId(key) !== b.kids[0]) throw new Error("備份檔裡的鑰匙跟編號對不上");
  return key;
}

/** 備份檔不能放在資料夾裡：那等於鑰匙跟鎖放一起。 */
export function checkTarget(file: string): void {
  const rel = relative(realpathSync.native(STATE_DIR), realpathSync.native(dirname(resolve(file))));
  if (!isAbsolute(rel) && rel.split(sep)[0] !== "..") throw new Error("不能存在 enil 的資料夾裡，請放到別的地方，最好不在這台電腦上");
}

/** 匯出，並重新讀回來解開一次，對得上才算成功、記進 vault.json。不覆蓋既有的檔案。 */
export async function exportKey(file: string, passphrase: string, cfg: VaultConfig, key: Buffer): Promise<void> {
  checkTarget(file);
  const text = await makeBackup(passphrase, key, cfg.id);
  const fd = openSync(file, "wx", 0o600);
  try {
    try { writeFileSync(fd, text, { flush: true }); } finally { closeSync(fd); }
    const back = readBackup(file);
    if (!(await openBackup(back, passphrase)).equals(key)) throw new Error("讀回來的不是同一把鑰匙");
    writeVault({ ...cfg, backup: { kid: cfg.kid, at: back.created } });
  } catch (err) {
    rmSync(file, { force: true }); // 上面剛建的，沒驗證過的備份不能留著讓人以為有備份
    throw err;
  }
}

/** 換過鑰匙之後，舊備份打不開新的資料，就是過期。 */
export const backupState = (cfg: VaultConfig): "none" | "ok" | "outdated" =>
  !cfg.backup ? "none" : cfg.backup.kid === cfg.kid ? "ok" : "outdated";

/** 狀態目錄裡加密過的每一段，與它的用途。 */
function sealedData(): { purpose: Purpose; kid: string; text: string }[] {
  const imports = join(STATE_DIR, "imports");
  let batches: string[] = [];
  try { batches = readdirSync(imports).filter((f) => f.endsWith(".jsonl")); } catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
  const files: [Purpose, string][] = [
    ["archive", ARCHIVE_FILE], ["storage", STORAGE_FILE], ["state", join(STATE_DIR, "state.enc")],
    ...batches.map((f): [Purpose, string] => ["import", join(imports, f)]),
  ];
  return files.flatMap(([purpose, file]) => {
    let raw: string;
    try {
      raw = readFileSync(file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    return raw.split("\n").flatMap((text) => {
      const kid = /^enil1\.([^.]*)\./.exec(text)?.[1];
      return kid === undefined ? [] : [{ purpose, kid, text }];
    });
  });
}

/**
 * 這把鑰匙是不是這台的：編號要對得上 vault.json 與加密過的資料（有哪個就對哪個），而且真的解得開幾行。
 * 回傳解開幾行；只有 vault.json、資料還沒加密過時是 0。對不上就丟錯。
 */
export function checkMatches(key: Buffer): number {
  const vault = vaultOf(key);
  const cfg = readVault();
  const data = sealedData();
  if (!cfg && !data.length) throw new Error("這台沒有加密過的資料可以核對。請先把 archive.jsonl 和 imports 放進 enil 的資料夾");
  const mine = data.filter((d) => d.kid === vault.kid).slice(0, 20);
  if ((cfg && cfg.kid !== vault.kid) || (data.length && !mine.length)) {
    const kids = new Set([...(cfg ? [cfg.kid] : []), ...data.map((d) => d.kid)]);
    throw new Error(`這份備份是別把鑰匙（備份是 ${vault.kid}，這台用的是 ${[...kids].join("、")}）`);
  }
  const opened = mine.filter((d) => { try { vault.open(d.purpose, d.text); return true; } catch { return false; } }).length;
  if (mine.length && !opened) throw new Error("鑰匙編號對得上，但這台的資料一行都解不開，可能是檔案壞了");
  return opened;
}

/**
 * 把備份裡的鑰匙交給選定的來源，最後才寫 vault.json。用新的 id 存，不會蓋掉保管處裡原有的。
 * 呼叫前 daemon 要先停。
 */
export async function importKey(b: Backup, key: Buffer, store: Exclude<StoreName, "file">, opts: StoreOpts = {}): Promise<VaultConfig> {
  checkMatches(key);
  const old = readVault();
  if (old && await loadKey(old).then(() => true, () => false)) throw new Error("這台已經拿得到這把鑰匙，不用匯入");
  const saved = await saveKey(store, randomUUID(), key, opts);
  const cfg: VaultConfig = { ...saved, on: old?.on ?? true, backup: { kid: saved.kid, at: b.created } };
  writeVault(cfg);
  return cfg;
}
