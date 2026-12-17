// 開啟、關閉加密時，把既有的檔案換過來。指令在 vault-cli.ts；daemon 每次啟動也用它補完沒換完的。
//
// 每個檔：寫 .tmp → 寫進硬碟 → 重新拿一次鑰匙，把 .tmp 讀回來逐行比對 → 一次換名。換名之前原檔完全沒動過，
// 所以哪一步斷掉都可以重跑。看不懂的行（半行、別把鑰匙、未來的版本）一個位元組都不動。
// 呼叫的人要占住 daemon 的 socket，或自己就是 daemon。
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { readArchive, unreadableLines } from "./archive.js";
import { ARCHIVE_FILE, IS_WINDOWS, replaceFile, STATE_DIR, STATE_FILE } from "./paths.js";
import { loadVip, putFile, VIP_FILE } from "./state-file.js";
import { DATA_FILES, importFiles, scanSealed } from "./vault-backup.js";
import { keyId, newKey, vaultOf, type Purpose, type Vault } from "./vault-format.js";
import { holding, isSealed, memoryFile, openText, openVault, refetch } from "./vault.js";
import { loadKey, readKeyFile, readVault, saveKey, updateVault, withVaultLock, writeVault, type StoreName, type StoreOpts, type VaultConfig } from "./vault-store.js";

const isMissing = (err: unknown) => (err as NodeJS.ErrnoException).code === "ENOENT";

/** 一個檔轉換的結果。kept：看不懂、原樣留著的行數。error：沒轉成，原檔沒動。 */
export interface Converted { file: string; changed: number; kept: number; error?: string }

// ------------------------------------------------------------------ 轉一個檔

// 一個字元一個位元組：寫到一半斷掉的中文字也要原封不動留著，轉成 utf8 就變樣了。
const textOf = (row: string) => Buffer.from(row, "latin1").toString();
const rawOf = (text: string) => Buffer.from(text).toString("latin1");
/** archive、imports 一行一筆，其他整個檔案是一筆。 */
const rowsOf = (purpose: Purpose, raw: Buffer) => {
  const all = raw.toString("latin1");
  return purpose === "archive" || purpose === "import" ? all.split("\n") : [all];
};

/** 換成另一種寫法。已經是了、或看不懂，就回 undefined。 */
function turn(vault: Vault, purpose: Purpose, row: string, on: boolean): string | undefined {
  if (isSealed(row) === on) return undefined;
  try {
    if (!on) return rawOf(vault.open(purpose, row));
    const text = textOf(row);
    JSON.parse(text);
    return rawOf(text) === row ? vault.seal(purpose, text) : undefined;
  } catch {
    return undefined;
  }
}

async function convert(purpose: Purpose, path: string, on: boolean): Promise<Converted> {
  const result: Converted = { file: path, changed: 0, kept: 0 };
  let tmp: string | undefined;
  try {
    const file = realpathSync(path); // 是捷徑的話換掉真正的檔案，不然明文還留在那一頭
    rmSync(`${file}.tmp`, { force: true }); // 上次中斷留下的
    const old = readFileSync(file);
    const before = rowsOf(purpose, old);
    const { vault } = holding()!;
    const after = before.map((row) => {
      const next = turn(vault, purpose, row, on);
      if (next !== undefined) result.changed++;
      else if (row && isSealed(row) !== on) result.kept++;
      return next ?? row;
    });
    if (!result.changed) return result;
    writeFileSync(tmp = `${file}.tmp`, after.join("\n"), { encoding: "latin1", mode: 0o600, flag: "wx", flush: true });

    const check = await refetch();
    const back = rowsOf(purpose, readFileSync(tmp));
    const same = back.length === before.length && back.every((row, i) =>
      row === before[i] || (on ? rawOf(check.open(purpose, row)) === before[i] : rawOf(check.open(purpose, before[i])) === row));
    if (!same) throw new Error("寫好的新檔讀回來跟原本不一樣");
    if (on && purpose === "archive") await keepPlain(old);
    if (!readFileSync(file).equals(old)) throw new Error("轉換的時候檔案被別的程式改過");
    replaceFile(tmp, file);
    return result;
  } catch (err) {
    if (isMissing(err) && !tmp) return result; // 沒有這個檔
    if (tmp) try { rmSync(tmp, { force: true }); } catch { /* 下次開頭會再清 */ }
    return { ...result, changed: 0, error: (err as Error).message };
  }
}

/** 每個檔各自轉，一個沒過不影響其他的。 */
async function convertAll(on: boolean): Promise<Converted[]> {
  const results: Converted[] = [];
  for (const [purpose, file] of DATA_FILES) if (purpose !== "state") results.push(await convert(purpose, file, on));
  try {
    for (const file of importFiles()) results.push(await convert("import", file, on));
  } catch (err) {
    results.push({ file: join(STATE_DIR, "imports"), changed: 0, kept: 0, error: (err as Error).message });
  }
  return results;
}

/** 各檔還有幾行明文、幾行加密過的。不用鑰匙。 */
export function countRows(): { file: string; plain: number; sealed: number; error?: string }[] {
  const count = (purpose: Purpose, file: string) => {
    try {
      const rows = rowsOf(purpose, readFileSync(file)).filter(Boolean);
      const sealed = rows.filter(isSealed).length;
      return [{ file, plain: rows.length - sealed, sealed }];
    } catch (err) {
      return isMissing(err) ? [] : [{ file, plain: 0, sealed: 0, error: (err as Error).message }];
    }
  };
  let batches: string[] = [];
  const failed = [];
  try { batches = importFiles(); } catch (err) { failed.push({ file: join(STATE_DIR, "imports"), plain: 0, sealed: 0, error: (err as Error).message }); }
  return [...DATA_FILES.flatMap(([purpose, file]) => count(purpose, file)), ...batches.flatMap((file) => count("import", file)), ...failed];
}

// ------------------------------------------------------------------ 開與關

/** 建一把新鑰匙（file 是讀外面交進來的）並登記，還沒打開。失敗就不寫 vault.json，等於沒開過。 */
export const createVault = (store: StoreName, opts: StoreOpts = {}): Promise<VaultConfig> => withVaultLock(async () => {
  if (readVault()) throw new Error("這台已經有鑰匙的設定，不再建一把");
  const { kids, unread } = scanSealed();
  for (const err of unread.values()) throw err;
  if (kids.size) throw new Error("這裡有加密過的資料，但沒有 vault.json。請先用 import-key 從金鑰備份檔救回，不能換一把新的");
  let cfg: VaultConfig;
  if (store === "file") {
    cfg = { v: 1, id: randomUUID(), kid: keyId(readKeyFile(opts)), store, on: false, ...(opts.acceptSameDisk && { acceptSameDisk: true }) };
  } else cfg = await saveKey(store, randomUUID(), newKey(), opts);
  writeVault(cfg);
  return cfg;
});

/** 打開並轉換既有的檔案。已經開著就把沒轉完的轉完。 */
export async function turnOn(passphrase?: string): Promise<Converted[]> {
  const cfg = readVault()!;
  if (!cfg.on) {
    // 還沒讀的提醒要在打開之前搬好：打開之後 daemon 一啟動就會換掉 state.json
    const vault = vaultOf(await loadKey(cfg, { passphrase }));
    const vip = JSON.stringify(loadVip());
    putFile(VIP_FILE, vault.seal("state", vip), true);
    if (vault.open("state", readFileSync(VIP_FILE, "utf8")) !== vip) throw new Error("還沒讀的提醒寫好後讀回來不一樣，沒有開啟");
    await updateVault((now) => ({ ...now, on: true }));
  }
  const failed = await openVault({ passphrase, remember: false });
  if (failed) throw failed;
  const results = await convertAll(true);
  try {
    for (const f of [`${STATE_FILE}.tmp`, STATE_FILE]) rmSync(f, { force: true }); // 有聊天室名稱與預覽。daemon 啟動會重寫
  } catch (err) {
    results.push({ file: STATE_FILE, changed: 0, kept: 0, error: (err as Error).message });
  }
  return results;
}

/** 解回明文，全部轉完才關掉。鑰匙留著。 */
export async function turnOff(passphrase?: string): Promise<Converted[]> {
  const failed = await openVault({ passphrase, remember: false });
  if (failed) throw failed;
  if (!holding()) return []; // 已經關著，也沒有加密過的內容
  const results = await convertAll(false);
  if (results.some((r) => r.error)) return results;
  if (readVault()!.on) {
    const vip = loadVip();
    if (!vip) throw new Error("上次還沒讀的提醒現在讀不到，加密還開著。請再執行一次");
    // 先放好再關：關掉之後 daemon（含舊版）是從 state.json 讀提醒
    putFile(STATE_FILE, JSON.stringify({ me: null, updatedAt: 0, login: { status: "idle" }, chats: [], vip, missing: [] }, null, 2), true);
    await updateVault((now) => ({ ...now, on: false }));
  }
  for (const f of [VIP_FILE, memoryFile("state.json")]) if (f) rmSync(f, { force: true });
  return results;
}

// ------------------------------------------------------------------ 舊的明文備份

const PLAIN = `${basename(ARCHIVE_FILE)}.plain-backup`;

/** 存檔轉換前留下的明文，舊到新。 */
export const plainBackups = (): string[] => readdirSync(STATE_DIR)
  .filter((f) => f.startsWith(PLAIN) && !f.endsWith(".tmp")).sort().map((f) => join(STATE_DIR, f));

/** 這次開機的編號，重開機才會變。不用時間算：對時會讓它看起來像重開過。問不出來是 undefined。 */
export function bootId(): string | undefined {
  try {
    if (process.platform === "linux") return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    const [cmd, ...args] = IS_WINDOWS
      ? [join(process.env.SystemRoot ?? "C:\\Windows", "System32", "reg.exe"), "query", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Memory Management\\PrefetchParameters", "/v", "BootId"]
      : ["/usr/sbin/sysctl", "-n", "kern.bootsessionuuid"];
    const out = execFileSync(cmd, args, { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] });
    return (IS_WINDOWS ? /0x[0-9a-f]+/i.exec(out)?.[0] : out.trim()) || undefined;
  } catch {
    return undefined;
  }
}

async function keepPlain(old: Buffer): Promise<void> {
  // 先記是哪次開機留的再留：反過來的話中間斷掉，舊的紀錄會讓它被當成重開機過、提早刪掉
  await updateVault((now) => ({ ...now, plainBoot: bootId() }));
  const had = plainBackups();
  if (had.some((f) => readFileSync(f).equals(old))) return; // 上次做到這裡中斷
  const file = join(STATE_DIR, had.length ? `${PLAIN}-${Date.now()}` : PLAIN);
  rmSync(`${file}.tmp`, { force: true });
  writeFileSync(`${file}.tmp`, old, { mode: 0o600, flag: "wx", flush: true });
  renameSync(`${file}.tmp`, file);
}

/** 備份裡的每一行現在的存檔都有才刪。回傳刪了哪些、留下哪些。要先有鑰匙。 */
export function dropPlain(): { dropped: string[]; kept: string[] } {
  const lines = new Set(readArchive()); // 沒有存檔是空的，那樣備份就是唯一的一份，全部留著
  const rows = new Set(lines.size ? rowsOf("archive", readFileSync(ARCHIVE_FILE)) : []);
  const has = (row: string) => {
    if (rows.has(row)) return true;
    try { return lines.has(openText("archive", textOf(row))); } catch { return false; }
  };
  const result = { dropped: [] as string[], kept: [] as string[] };
  for (const file of plainBackups()) {
    const safe = rowsOf("archive", readFileSync(file)).every((row) => !row || has(row));
    if (safe) rmSync(file);
    (safe ? result.dropped : result.kept).push(file);
  }
  return result;
}

export const NOT_WIPED = "刪掉不等於清乾淨：硬碟（尤其是 SSD）、雲端同步、檔案歷程記錄、Time Machine、快照裡都可能還有舊的明文。要徹底擋住，請用全碟加密。";

/** daemon 拿到鑰匙後、登入前叫一次：補完還沒換過來的明文，處理舊的明文備份。出錯只講，不擋啟動。 */
export async function finishMigration(): Promise<void> {
  try {
    if (!readVault()?.on || !holding()) return;
    for (const { file, changed, error } of await convertAll(true)) {
      if (error) console.warn(`⚠️  ${basename(file)} 還有明文，這次沒轉成，下次啟動再試：${error}`);
      else if (changed) console.log(`🔒 ${basename(file)} 補加密了 ${changed} 筆`);
    }
    const left = plainBackups();
    if (!left.length) return;
    const boot = bootId();
    const { plainBoot } = readVault()!;
    readArchive();
    if (!boot || !plainBoot || plainBoot === boot || unreadableLines()) {
      if (boot && !plainBoot) await updateVault((now) => ({ ...now, plainBoot: boot }));
      const when = unreadableLines() ? "存檔有幾行解不開，所以不會自動刪" : boot ? "重開機後確認存檔都解得開，就會自動刪掉" : "這台查不出有沒有重開機，不會自動刪";
      console.warn(`⚠️  還留著開啟加密前的明文存檔（${left.join("、")}），${when}。要現在刪，請停掉 daemon 後執行 vault-cli.ts clean`);
      return;
    }
    const { dropped, kept } = dropPlain();
    if (dropped.length) console.log(`🧹 已刪掉開啟加密前的明文存檔：${dropped.join("、")}。${NOT_WIPED}`);
    if (kept.length) console.warn(`⚠️  明文備份裡有現在的存檔沒有的內容，沒有刪，請自己看過：${kept.join("、")}`);
  } catch (err) {
    console.warn("⚠️  檢查剩下的明文時出錯，下次啟動再試：", (err as Error).message);
  }
}
