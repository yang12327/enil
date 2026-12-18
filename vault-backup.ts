// 金鑰備份檔（.enilkey）：主鑰用自訂密碼鎖起來，檔案加密碼兩樣都有才打得開。
// 指令在 vault-cli.ts。錯誤訊息不能帶鑰匙或密碼。
import { randomUUID } from "node:crypto";
import { closeSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ARCHIVE_FILE, CATCHUP_FILE, STATE_DIR, STORAGE_FILE } from "./paths.js";
import { checkWrapped, keyId, tornSeal, unwrapKey, vaultOf, wrapKey, type Purpose, type Wrapped } from "./vault-format.js";
import { readVault, saveKey, whyNoKey, withVaultLock, writeVault, type StoreName, type StoreOpts, type VaultConfig } from "./vault-store.js";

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
type Head = Omit<Backup, "kdf" | "box">;
const bindOf = (b: Head) => JSON.stringify([b.format, b.v, b.vault, b.kids, b.created]);

export async function makeBackup(passphrase: string, key: Buffer, vault: string): Promise<string> {
  const head: Head = { format: "enil-key-backup", v: 1, vault, kids: [keyId(key)], created: new Date().toISOString() };
  return JSON.stringify({ ...head, ...await wrapKey(passphrase, key, bindOf(head)) }, null, 2) + "\n";
}

const MAX_SIZE = 4096;
/** 最多只讀到上限多一個 byte，檔案多大都不會整個讀進來。 */
function readSmall(file: string): string {
  const buf = Buffer.alloc(MAX_SIZE + 1);
  const fd = openSync(file, "r");
  let size = 0;
  try {
    for (let n; (n = readSync(fd, buf, size, buf.length - size, null)); ) size += n;
  } finally {
    closeSync(fd);
  }
  if (size > MAX_SIZE) throw new Error("這不是 enil 的金鑰備份檔：檔案太大");
  return buf.toString("utf8", 0, size);
}

/** 讀檔並檢查格式，還不需要密碼。壞掉、新版、密碼錯是三種不同的說法，不能混在一起。 */
export const readBackup = (file: string): Backup => parseBackup(readSmall(file));

/** 備份檔的內容（從檔案或記憶體來的）。 */
export function parseBackup(text: string): Backup {
  let b: Backup;
  try {
    b = JSON.parse(text);
  } catch {
    throw new Error("這不是 enil 的金鑰備份檔，或檔案不完整"); // 原本的錯誤會帶出檔案內容
  }
  if (b?.format !== "enil-key-backup") throw new Error("這不是 enil 的金鑰備份檔");
  if (Number.isInteger(b.v) && b.v > 1) throw new Error("這是新版的金鑰備份檔，請更新 enil");
  const ok = b.v === 1 && typeof b.vault === "string" && b.vault !== "" &&
    typeof b.created === "string" && /^\d{4}-\d\d-\d\dT/.test(b.created) && !Number.isNaN(Date.parse(b.created)) &&
    Array.isArray(b.kids) && b.kids.length === 1 && typeof b.kids[0] === "string" && /^[0-9a-f]{8}$/.test(b.kids[0]);
  if (!ok) throw new Error("檔案壞了：格式不對，或內容不完整");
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

/**
 * 匯出，並重新讀回來解開一次，對得上才算成功、記進 vault.json。不覆蓋既有的檔案。
 * cfg 是拿鑰匙時的設定：等人輸入密碼的期間可能有別的視窗改過，改過就停，不能把舊的蓋回去。
 */
export async function exportKey(file: string, passphrase: string, cfg: VaultConfig, key: Buffer): Promise<void> {
  checkTarget(file);
  await withVaultLock(async () => {
    const now = readVault();
    if (now?.id !== cfg.id || now.kid !== cfg.kid || now.store !== cfg.store) throw new Error("鑰匙的設定剛剛被別的視窗改過，請重新匯出");
    const text = await makeBackup(passphrase, key, cfg.id);
    const fd = openSync(file, "wx", 0o600);
    try {
      try { writeFileSync(fd, text, { flush: true }); } finally { closeSync(fd); }
      const back = readBackup(file);
      if (!(await openBackup(back, passphrase)).equals(key)) throw new Error("讀回來的不是同一把鑰匙");
      writeVault({ ...now, backup: { kid: now.kid, at: back.created } });
    } catch (err) {
      rmSync(file, { force: true }); // 上面剛建的，沒驗證過的備份不能留著讓人以為有備份
      throw new Error(`沒有匯出成功，剛寫的備份檔已經刪掉：${(err as Error).message}`);
    }
  });
}

/**
 * 給網頁下載的備份：不寫檔，做好後從文字重新解開一次，對得上才交出去。
 * 不記「已備份」：呼叫方收到完整檔案後用 confirm 的編號回報，才寫 vault.json（vault.ts 的 confirmExport）。
 */
export async function backupText(passphrase: string, cfg: VaultConfig, key: Buffer): Promise<{ text: string; created: string }> {
  const text = await makeBackup(passphrase, key, cfg.id);
  const back = parseBackup(text);
  if (!(await openBackup(back, passphrase)).equals(key)) throw new Error("沒有匯出成功：解回來的不是同一把鑰匙");
  return { text, created: back.created };
}

/** 換過鑰匙之後，舊備份打不開新的資料，就是過期。 */
export const backupState = (cfg: VaultConfig): "none" | "ok" | "outdated" =>
  !cfg.backup ? "none" : cfg.backup.kid === cfg.kid ? "ok" : "outdated";

/** 會加密的檔案，不含匯入的。 */
export const DATA_FILES: readonly [Purpose, string][] = [
  ["archive", ARCHIVE_FILE], ["storage", STORAGE_FILE], ["state", join(STATE_DIR, "state.enc")], ["catchup", CATCHUP_FILE],
];

export const IMPORT_DIRS = [join(STATE_DIR, "imports"), join(STATE_DIR, "imports", "removed")];

/** 匯入的每一批，含撤回的。列不出來的資料夾交給 failed，另一個照常。 */
export const importFiles = (failed: (dir: string, err: Error) => void): string[] => IMPORT_DIRS.flatMap((dir) => {
  try {
    return readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => join(dir, f));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") failed(dir, err as Error);
    return [];
  }
});

/**
 * 一個檔裡加密過的行與它的鑰匙編號。torn：格式上就確定是寫到一半的（tornSeal），用哪把都解不開、原樣留著，不算任何一把的資料。
 * 只看格式、不看有沒有換行：少了換行的完整密文照樣是那把鑰匙的資料，之後續寫補上換行也不會改變判斷。
 * 掃描、換鑰匙、匯入核對都用這一個判斷。
 */
export function sealedRows(text: string): { row: string; kid: string; torn: boolean }[] {
  return text.split("\n").flatMap((row) => {
    const kid = /^enil\d+\.([^.]*)\./.exec(row)?.[1] ?? (/^enil1\./.test(row) ? "" : undefined);
    return kid === undefined ? [] : [{ row, kid, torn: tornSeal(row) }];
  });
}

/** 狀態目錄裡加密過的資料：用到哪幾把鑰匙（counts 是各幾行）、最多 20 筆樣本，寫到一半的行數另外算。unread 是讀不了、不知道有沒有的。一次只讀一個檔，讀完就放掉。 */
export function scanSealed() {
  const unread = new Map<Purpose, Error>();
  const read = <T>(purpose: Purpose, get: () => T, none: T): T => {
    try { return get(); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") unread.set(purpose, err as Error);
      return none;
    }
  };
  const batches = importFiles((_dir, err) => unread.set("import", err));
  const files = [...DATA_FILES, ...batches.map((f): [Purpose, string] => ["import", f])];
  const kids = new Set<string>();
  const counts = new Map<string, number>();
  const samples: { purpose: Purpose; text: string }[] = [];
  let torn = 0;
  for (const [purpose, file] of files) {
    for (const { row, kid, torn: cut } of sealedRows(read(purpose, () => readFileSync(file, "utf8"), ""))) {
      if (cut) { torn++; continue; }
      kids.add(kid);
      counts.set(kid, (counts.get(kid) ?? 0) + 1);
      if (samples.length < 20) samples.push({ purpose, text: row });
    }
  }
  return { kids, counts, samples, torn, unread };
}

/** 還有幾行是這把鑰匙的資料。有檔案讀不了就是 undefined：不知道，不能當成沒有。 */
export function stillNeeded(kid: string): number | undefined {
  const { counts, unread } = scanSealed();
  return unread.size ? undefined : counts.get(kid) ?? 0;
}

/** 有沒有加密過的內容，連寫到一半的也算：用來擋住「當成從沒加密過」的動作（建新鑰匙、寫明文）。 */
export const anySealed = (scan: Pick<ReturnType<typeof scanSealed>, "kids" | "torn">): boolean => scan.kids.size > 0 || scan.torn > 0;

/**
 * 這把鑰匙是不是這台的：vault.json 與所有加密過的資料都要是同一個編號，而且抽查解得開。
 * 回傳解開幾筆；只有 vault.json、資料還沒加密過時是 0。對不上就丟錯。
 */
export function checkMatches(key: Buffer, cfg: VaultConfig | undefined): number {
  const vault = vaultOf(key);
  const { kids, samples, unread } = scanSealed();
  for (const err of unread.values()) throw err;
  if (cfg) kids.add(cfg.kid);
  if (!kids.size) throw new Error("這台沒有加密過的資料可以核對。請先把 archive.jsonl 和 imports 放進 enil 的資料夾");
  const list = [...kids].join("、");
  if (!kids.has(vault.kid) && cfg?.retired?.includes(vault.kid)) {
    throw new Error(`這份備份是換鑰匙（rotate）之前的那把（${vault.kid}）：打得開換鑰匙之前留下的檔案副本，打不開現在的資料（現在用的是 ${list}）。請用換鑰匙之後匯出的備份`);
  }
  if (!kids.has(vault.kid)) throw new Error(`這份備份是別把鑰匙（備份是 ${vault.kid}，這台用的是 ${list}）`);
  if (kids.size > 1) throw new Error(`這台的資料或設定混了不只一把鑰匙（${list}），這份備份只有 ${vault.kid}。可能是合併過別台的檔案，請只留同一台的再試`);
  const opened = samples.filter((d) => { try { vault.open(d.purpose, d.text); return true; } catch { return false; } }).length;
  if (samples.length && !opened) throw new Error(`鑰匙編號對得上，但抽查的 ${samples.length} 筆都打不開，可能是檔案壞了`);
  return opened;
}

/** 匯入會換掉什麼，要先給人看。沒有設定過回 undefined；本來就拿得到鑰匙的話不必匯入，丟錯。 */
export async function importNotice(old: VaultConfig | undefined): Promise<string | undefined> {
  if (!old) return undefined;
  const why = await whyNoKey(old);
  if (!why) throw new Error("這台已經拿得到這把鑰匙，不用匯入");
  return {
    "need-passphrase": "這台現在用開機密碼保管鑰匙。匯入後會換掉，舊的開機密碼就不能用了。還記得的話不用匯入。",
    missing: `這台原本的鑰匙不見了（${why.message}）。匯入後會改用新存的這一把。`,
    locked: `這台原本的鑰匙現在讀不到（${why.message}），可能晚點就好。匯入後會改用新存的這一把，原本的不會刪。`,
  }[why.code];
}

/**
 * 把備份裡的鑰匙交給選定的來源，最後才寫 vault.json。用新的 id 存，不會蓋掉保管處裡原有的，也不刪。
 * 會換掉 vault.json 裡原本的設定，呼叫前要先給人看 importNotice()，daemon 也要先停。
 */
export async function importKey(b: Backup, key: Buffer, store: Exclude<StoreName, "file">, opts: StoreOpts = {}): Promise<VaultConfig> {
  return withVaultLock(async () => {
    const old = readVault();
    checkMatches(key, old); // 等人選擇的期間檔案可能變過，寫之前再看一次
    await importNotice(old);
    const saved = await saveKey(store, randomUUID(), key, opts);
    const cfg: VaultConfig = { ...saved, on: old?.on ?? true, backup: { kid: saved.kid, at: b.created } };
    try {
      writeVault(cfg);
    } catch (err) {
      const where = store === "passphrase" ? "新的開機密碼沒有生效" : `鑰匙已經存到 ${store}（id ${saved.id}），不會自動刪；再匯入一次會另外存一把`;
      throw new Error(`設定沒有寫成功，這台維持原樣。${where}。原因：${(err as Error).message}`);
    }
    return cfg;
  });
}
