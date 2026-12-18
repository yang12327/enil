// 開啟、關閉加密時，把既有的檔案換過來。指令在 vault-cli.ts；daemon 每次啟動也用它補完沒換完的。
//
// 每個檔：寫 .tmp → 寫進硬碟 → 重新拿一次鑰匙，把 .tmp 讀回來逐行比對 → 一次換名。換名之前原檔完全沒動過，
// 所以哪一步斷掉都可以重跑。看不懂的行（半行、別把鑰匙、未來的版本）一個位元組都不動。
// 呼叫的人要占住 daemon 的 socket，或自己就是 daemon。
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { batchLeftovers } from "./archive.js";
import { ARCHIVE_FILE, IS_WINDOWS, replaceFile, STATE_DIR, STATE_FILE } from "./paths.js";
import { movableVip, plainState, putFile, VIP_FILE } from "./state-file.js";
import { anySealed, backupState, DATA_FILES, IMPORT_DIRS, importFiles, scanSealed, sealedRows, stillNeeded } from "./vault-backup.js";
import { keyId, newKey, tornSeal, vaultOf, type Purpose, type Vault } from "./vault-format.js";
import { forget, holding, isSealed, memoryFile, memoryKey, openVault, refetch } from "./vault.js";
import { dropKey, loadKey, oldOf, readKeyFile, readVault, saveKey, updateVault, VaultError, withVaultLock, writeVault, type StoreName, type StoreOpts, type VaultConfig } from "./vault-store.js";

const isMissing = (err: unknown) => (err as NodeJS.ErrnoException).code === "ENOENT";
const messageOf = (err: unknown) => (err as Error).message;

/** 一個檔轉換的結果。kept：該換卻沒換、原樣留著的行數（換鑰匙時是所有不是新鑰匙的行：殘行、明文都算）。error：沒轉成，原檔沒動。 */
/** undecryptable：有解不開的密文，不是讀寫出錯。cleanup：設定已經關了，只是最後清理失敗。 */
export interface Converted { file: string; changed: number; kept: number; error?: string; undecryptable?: true; cleanup?: true }
const failed = (file: string, error: string): Converted => ({ file, changed: 0, kept: 0, error });

// ------------------------------------------------------------------ 轉一個檔

// 一個字元一個位元組：寫到一半斷掉的中文字也要原封不動留著，轉成 utf8 就變樣了。
const textOf = (row: string) => Buffer.from(row, "latin1").toString();
const rawOf = (text: string) => Buffer.from(text).toString("latin1");
const byLine = (purpose: Purpose) => purpose === "archive" || purpose === "import";
/** archive、imports 一行一筆，其他整個檔案是一筆。 */
const rowsOf = (purpose: Purpose, raw: Buffer) => {
  const all = raw.toString("latin1");
  return byLine(purpose) ? all.split("\n") : [all];
};
const opens = (vault: Vault, purpose: Purpose, row: string) => { try { vault.open(purpose, row); return true; } catch { return false; } };
const kidOf = (row: string) => /^enil\d+\.([^.]*)\./.exec(row)?.[1];

/** true 加密、false 解回明文、old：舊鑰匙加密的改用目前這把（rotate）。 */
type Mode = boolean | { old: string };

/** 換成另一種寫法。已經是了、或看不懂，就回 undefined。 */
function turn(vault: Vault, purpose: Purpose, row: string, on: Mode): string | undefined {
  if (typeof on === "object") {
    try { return kidOf(row) === on.old ? vault.seal(purpose, vault.open(purpose, row)) : undefined; } catch { return undefined; }
  }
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

/** count：連原本就是密文、卻解不開的也算進 kept（要多解一次，daemon 啟動時不做）。 */
async function convert(purpose: Purpose, path: string, on: Mode, count: boolean): Promise<Converted> {
  const result: Converted = { file: path, changed: 0, kept: 0 };
  let tmp: string | undefined;
  try {
    const file = realpathSync(path); // 是捷徑的話換掉真正的檔案，不然明文還留在那一頭
    rmSync(`${file}.tmp`, { force: true }); // 上次中斷留下的
    const old = readFileSync(file);
    const before = rowsOf(purpose, old);
    const vault = holding()!;
    const after = before.map((row) => {
      const next = turn(vault, purpose, row, on);
      if (next !== undefined) result.changed++;
      else if (typeof on === "object" ? row && (kidOf(row) !== vault.kid || tornSeal(row)) : row && (isSealed(row) !== on || (count && !opens(vault, purpose, row)))) result.kept++;
      return next ?? row;
    });
    if (!result.changed) return result;
    writeFileSync(tmp = `${file}.tmp`, after.join("\n"), { encoding: "latin1", mode: 0o600, flag: "wx", flush: true });

    const check = await refetch();
    const back = rowsOf(purpose, readFileSync(tmp));
    const same = back.length === before.length && back.every((row, i) =>
      row === before[i] || (typeof on === "object" ? check.open(purpose, row) === vault.open(purpose, before[i])
        : on ? rawOf(check.open(purpose, row)) === before[i] : rawOf(check.open(purpose, before[i])) === row));
    if (!same) throw new Error("寫好的新檔讀回來跟原本不一樣");
    if (on === true && byLine(purpose)) await keepPlain(path, old);
    if (!readFileSync(file).equals(old)) throw new Error("轉換的時候檔案被別的程式改過");
    replaceFile(tmp, file);
    return result;
  } catch (err) {
    if ((err as { timeout?: true }).timeout) { if (tmp) rmSync(tmp, { force: true }); throw err; } // 保管處沒回應：後面的檔也一樣，停下來
    if (isMissing(err) && !tmp) return result; // 沒有這個檔
    if (tmp) try { rmSync(tmp, { force: true }); } catch { /* 下次開頭會再清 */ }
    return { ...result, changed: 0, error: messageOf(err) };
  }
}

/** 會加密的檔案，不含 state.enc（提醒另外搬）。讀不了的資料夾放進 errors。 */
function files(errors: Converted[]): [Purpose, string][] {
  const imports = importFiles((dir, err) => errors.push(failed(dir, messageOf(err))));
  return [...DATA_FILES.filter(([p]) => p !== "state"), ...imports.map((f): [Purpose, string] => ["import", f])];
}
/** 同上，加上還沒讀的提醒（state.enc）。 */
const allFiles = (errors: Converted[]): [Purpose, string][] => [...files(errors), ["state", VIP_FILE]];

/** 先清掉上次中斷留下的，再每個檔各自轉，一個沒過不影響其他的。 */
async function convertAll(on: boolean, count: boolean): Promise<Converted[]> {
  const results = clearLeftovers();
  for (const [purpose, file] of files(results)) results.push(await convert(purpose, file, on, count));
  return results;
}

/** 關閉之前先看：有解不開的密文、或提醒讀不到，就一個檔都不動。 */
function unopenable(vault: Vault): Converted[] {
  const results: Converted[] = [];
  for (const [purpose, file] of allFiles(results)) {
    try {
      const rows = rowsOf(purpose, readFileSync(file));
      const bad = rows.flatMap((row, i) => isSealed(row) && !opens(vault, purpose, row) ? [i + 1] : []);
      if (!bad.length) continue;
      const where = byLine(purpose) ? `有 ${bad.length} 行解不開（第 ${bad.slice(0, 10).join("、")}${bad.length > 10 ? " …" : ""} 行）` : "整個檔案解不開";
      results.push({ ...failed(file, where), undecryptable: true });
    } catch (err) {
      if (!isMissing(err)) results.push(failed(file, `讀不了：${messageOf(err)}`));
    }
  }
  return results;
}

/** 各檔還有幾行明文、幾行加密過的。不用鑰匙。 */
export function countRows(): { file: string; plain: number; sealed: number; error?: string }[] {
  const errors: Converted[] = [];
  const counted = allFiles(errors).flatMap(([purpose, file]) => {
    try {
      const rows = rowsOf(purpose, readFileSync(file)).filter(Boolean);
      const sealed = rows.filter(isSealed).length;
      return [{ file, plain: rows.length - sealed, sealed }];
    } catch (err) {
      return isMissing(err) ? [] : [{ file, plain: 0, sealed: 0, error: messageOf(err) }];
    }
  });
  return [...counted, ...errors.map(({ file, error }) => ({ file, plain: 0, sealed: 0, error }))];
}

// ------------------------------------------------------------------ 中斷留下的暫存檔

// 只認得自己取的名字，名稱完全相符才算。vault.json 的暫存檔裡沒有明文，別的程式可能正在寫，不碰。
const BACKUP = String.raw`\.plain-backup(?:-\d{13})?`;
const OWN_TMP = new RegExp(String.raw`^(?:(?:storage|catchup|state)\.json|state\.enc|archive\.jsonl(?:${BACKUP})?)\.tmp$`);

const listOf = (dir: string) => { try { return readdirSync(dir); } catch { return []; } };

/** 上次中斷留下的暫存檔，可能是明文。 */
export const leftovers = (): string[] => [
  ...listOf(STATE_DIR).filter((f) => OWN_TMP.test(f)).map((f) => join(STATE_DIR, f)),
  ...batchLeftovers(),
];

function clearLeftovers(): Converted[] {
  return leftovers().flatMap((f) => {
    try { rmSync(f, { force: true }); return []; } catch (err) { return [failed(f, `上次中斷留下的暫存檔刪不掉：${messageOf(err)}`)]; }
  });
}

// ------------------------------------------------------------------ 開與關

/** 建一把新鑰匙（file 是讀外面交進來的）並登記，還沒打開。失敗就不寫 vault.json，等於沒開過。 */
export const createVault = (store: StoreName, opts: StoreOpts = {}): Promise<VaultConfig> => withVaultLock(async () => {
  if (readVault()) throw new Error("這台已經有鑰匙的設定，不再建一把");
  const scan = scanSealed();
  for (const err of scan.unread.values()) throw err;
  if (anySealed(scan)) throw new Error("這裡有加密過的資料，但沒有 vault.json。請先用 import-key 從金鑰備份檔救回，不能換一把新的");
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
    const vip = JSON.stringify(movableVip(STATE_FILE));
    putFile(VIP_FILE, vault.seal("state", vip), true);
    if (vault.open("state", readFileSync(VIP_FILE, "utf8")) !== vip) throw new Error("還沒讀的提醒寫好後讀回來不一樣，沒有開啟");
    await updateVault((now) => ({ ...now, on: true }));
  }
  const opened = await openVault({ passphrase, remember: false });
  if (opened) throw opened;
  const results = await convertAll(true, true);
  try {
    if (plainState()) rmSync(STATE_FILE); // 有聊天室名稱與預覽。daemon 啟動會重寫；Linux 指到記憶體的捷徑不動
  } catch (err) {
    results.push(failed(STATE_FILE, messageOf(err)));
  }
  return results;
}

/** 解回明文，全部解得回來才動手、全部轉完才關掉。鑰匙留著。 */
export async function turnOff(passphrase?: string): Promise<Converted[]> {
  const opened = await openVault({ passphrase, remember: false });
  if (opened) throw opened;
  const vault = holding();
  if (!vault) return clearLeftovers(); // 已經關著，也沒有加密過的內容
  const on = readVault()!.on;
  const blocked = unopenable(vault);
  let vip: object[] = [];
  if (on && !blocked.some((r) => r.file === VIP_FILE)) { // 已經說過讀不了就不再說一次
    try { vip = movableVip(VIP_FILE, (text) => vault.open("state", text)); } catch (err) { blocked.push(failed(VIP_FILE, messageOf(err))); }
  }
  if (blocked.length) return blocked;
  const results = await convertAll(false, false);
  if (results.some((r) => r.error)) return results;
  // 最後幾步失敗也要交回前面的結果：資料檔已經解回了，要讓人知道再跑一次
  let step = STATE_FILE;
  try {
    if (on) {
      // 先放好再關：關掉之後 daemon（含舊版）是從 state.json 讀提醒
      putFile(STATE_FILE, JSON.stringify({ me: null, updatedAt: 0, login: { status: "idle" }, chats: [], vip, missing: [] }, null, 2), true);
      step = join(STATE_DIR, "vault.json");
      await updateVault((now) => ({ ...now, on: false }));
    }
  } catch (err) {
    return [...results, failed(step, messageOf(err))];
  }
  for (const f of [VIP_FILE, memoryFile("state.json")]) {
    try { if (f) rmSync(f, { force: true }); } catch (err) { results.push({ ...failed(f!, `清理沒完成：${messageOf(err)}`), cleanup: true }); }
  }
  return results;
}

// ------------------------------------------------------------------ 換鑰匙（rotate）

/**
 * 第一步：新的一把存進同一種保管處，vault.json 換成新的、舊的記在 old。已經在換就沿用，不再多建一把。
 * 中斷在存好新鑰匙、還沒寫 vault.json 之間，保管處會多一把用不到的（不會自動刪）。
 */
export const beginRotate = (passphrase?: string): Promise<void> => withVaultLock(async () => {
  const cfg = readVault();
  if (!cfg) throw new Error("這台還沒有開啟加密，沒有鑰匙可以換");
  if (cfg.old) return;
  if (cfg.store === "file") throw new Error("鑰匙檔是由外面交進來的，enil 不能換。請先用 move 換到別的保管方式，再執行 rotate");
  await loadKey(cfg, { passphrase }); // 舊的要拿得到；開機密碼打錯在這裡停
  const saved = await saveKey(cfg.store, randomUUID(), newKey(), { passphrase });
  const { wrapped, ...rest } = cfg;
  writeVault({ ...rest, id: saved.id, kid: saved.kid, ...(saved.wrapped && { wrapped: saved.wrapped }),
    old: { id: cfg.id, kid: cfg.kid, ...(wrapped && { wrapped }) }, retired: [...(cfg.retired ?? []), cfg.kid] });
});

/**
 * 每個檔（含撤回的批次與提醒）還要靠舊鑰匙的行。確定寫到一半的（sealedRows 的 torn）用哪把都解不開，原樣留著、不算；
 * 看起來完整、舊鑰匙卻解不開的分不出來，也擋住：匯入金鑰備份時它會被當成另一把鑰匙的資料。
 */
function needOld(): Converted[] {
  const vault = holding()!;
  const old = readVault()?.old?.kid;
  const results: Converted[] = [];
  for (const [purpose, file] of allFiles(results)) {
    try {
      const rows = sealedRows(readFileSync(file, "latin1")).filter((r) => r.kid === old && !r.torn);
      const bad = rows.filter((r) => !opens(vault, purpose, r.row)).length;
      if (rows.length - bad) results.push(failed(file, `還有 ${rows.length - bad} 筆是舊鑰匙加密的`));
      if (bad) results.push(failed(file, `有 ${bad} 行看起來完整，舊鑰匙卻解不開（可能被改過或寫壞了），分不出還要不要舊鑰匙。請把那幾行移到別的地方再執行`));
    } catch (err) {
      if (!isMissing(err)) results.push(failed(file, `讀不了：${messageOf(err)}`));
    }
  }
  return results;
}

/** 第二步：舊鑰匙加密的行改用新的，再從頭看一次還有沒有要靠舊鑰匙的。有沒換完的放 error，兩把都留著。 */
export async function rotateFiles(passphrase?: string): Promise<Converted[]> {
  const opened = await openVault({ passphrase, remember: false });
  if (opened) throw opened;
  const old = readVault()?.old;
  if (!old) return [];
  const results = clearLeftovers();
  for (const [purpose, file] of allFiles(results)) results.push(await convert(purpose, file, { old: old.kid }, true));
  if (results.some((r) => r.error)) return results;
  return [...results, ...needOld()];
}

/** 最後一步：沒有要靠舊鑰匙的行、新的備份也匯出了，才拿掉舊鑰匙。回傳保管處裡沒刪成的。 */
export async function finishRotate(): Promise<Converted[]> {
  await withVaultLock(async () => {
    const cfg = readVault()!;
    if (!cfg.old) return;
    const left = needOld();
    if (left.length) throw new Error(`還有檔案要靠舊鑰匙：${left.map((r) => `${basename(r.file)}（${r.error}）`).join("、")}`);
    if (backupState(cfg) !== "ok") throw new Error("還沒匯出新鑰匙的備份，舊鑰匙先留著");
    const { old, ...rest } = cfg;
    forget(old.id); // 拿掉 old 之後就不知道這個 id 了，所以先清
    writeVault({ ...rest, ...(cfg.store !== "passphrase" && { drop: [...(cfg.drop ?? []), { store: cfg.store, id: old.id, from: "rotate" as const }] }) });
  });
  return dropPending();
}

/** 刪掉保管處裡等著刪的舊鑰匙，刪成一個拿掉一個。正在用的那把絕不刪。 */
export async function dropPending(): Promise<Converted[]> {
  const errors: Converted[] = [];
  for (const d of readVault()?.drop ?? []) {
    const done = (now: VaultConfig) => {
      const drop = now.drop?.filter((x) => x.store !== d.store || x.id !== d.id);
      return { ...now, drop: drop?.length ? drop : undefined };
    };
    try {
      const now = readVault()!;
      if (now.store !== d.store || now.id !== d.id) await dropKey(d.store, d.id);
      await updateVault(done);
    } catch (err) {
      errors.push(failed(`${d.store}（id ${d.id}）`, messageOf(err)));
    }
  }
  return errors;
}

// ------------------------------------------------------------------ 換保管方式（move）

/**
 * 同一把鑰匙換一種保管方式，存檔不重寫。新的存好、讀回來比對過才改 vault.json，舊的記進 drop，由 dropPending() 刪。
 * id 不變：記憶體檔案的名稱跟著它。上次存好卻沒寫 vault.json 的，讀得到同一把就沿用。
 */
export const moveKey = (to: Exclude<StoreName, "file" | "systemd">, opts: { passphrase?: string; newPassphrase?: string } = {}): Promise<void> => withVaultLock(async () => {
  const cfg = readVault();
  if (!cfg) throw new Error("這台還沒有開啟加密，沒有鑰匙可以搬");
  if (cfg.old) throw new Error("換鑰匙（rotate）還沒做完，請先再執行一次 rotate");
  if (cfg.store === to) throw new Error(`鑰匙已經放在 ${to}`);
  const key = await loadKey(cfg, { passphrase: opts.passphrase });
  const { wrapped, acceptSameDisk, ...rest } = cfg;
  const there = to === "keyring" ? await loadKey({ ...rest, store: to }).catch(() => undefined) : undefined;
  const saved = there?.equals(key) ? undefined : await saveKey(to, cfg.id, key, { passphrase: opts.newPassphrase });
  const away = cfg.store === "keyring" || cfg.store === "systemd" ? [{ store: cfg.store, id: cfg.id, from: "move" as const }] : [];
  const drop = [...(cfg.drop ?? []), ...away];
  writeVault({ ...rest, store: to, ...(saved?.wrapped && { wrapped: saved.wrapped }), ...(drop.length ? { drop } : {}) });
  if (cfg.store === "passphrase") forget(cfg.id);
});

// ------------------------------------------------------------------ 重新開始（reset）

/**
 * 實際拿不拿得到要用的鑰匙，拿不到回原因。開機密碼保管的先看記憶體裡留的那份，passphrase 是人輸入的。
 * 換鑰匙做到一半時，舊的那把只在還有資料要靠它、或只是暫時讀不到時才算數。
 */
export async function keyTrouble(cfg: VaultConfig, passphrase?: string): Promise<VaultError | undefined> {
  const why = async (c: VaultConfig) => c.store === "passphrase" && memoryKey(cfg, c.kid) ? undefined
    : loadKey(c, { passphrase }).then(() => undefined, (err) => { if (err instanceof VaultError) return err; throw err; });
  const now = await why(cfg);
  if (now || !cfg.old) return now;
  const old = await why(oldOf(cfg)!);
  if (!old || old.code === "locked") return old;
  // 確定拿不到：已知沒有資料靠它才略過；讀不到檔就不知道，要等
  const left = stillNeeded(cfg.old.kid);
  if (left === undefined) return new VaultError("locked", "有檔案暫時讀不了，不確定還有沒有資料要靠舊鑰匙，請稍後再試");
  return left ? old : undefined;
}

/** 鑰匙真的找不回來才能 reset。可以就回 undefined，不行回原因。開機密碼保管的，人沒輸入（說忘了）才放行。 */
export async function resetBlocked(passphrase?: string): Promise<string | undefined> {
  const cfg = readVault();
  if (!cfg) return anySealed(scanSealed()) ? undefined : "這裡沒有加密過的資料，不用 reset";
  const why = await keyTrouble(cfg, passphrase);
  if (!why) return "鑰匙拿得到，不用 reset";
  if (why.code === "locked") return `鑰匙現在讀不到，但可能晚點就好（${why.message}），所以不能 reset`;
  if (why.code === "need-passphrase" && passphrase !== undefined) return `開機密碼不對（${why.message}）。真的忘了的話，問密碼時直接按 Enter`;
  return undefined;
}

/**
 * 要改名保留的檔案：每個資料檔（含撤回的批次與提醒，不管有沒有加密：沒轉完的明文憑證之後會被自動載入）、
 * 明文的 state.json。vault.json 放最後：中斷的話重跑還認得出要 reset。
 */
export function lockedFiles(): string[] {
  const errors: Converted[] = [];
  const list = allFiles(errors).map(([, file]) => file).filter((f) => existsSync(f));
  for (const e of errors) throw new Error(`${e.file} 讀不了：${e.error}`);
  if (plainState()) list.push(STATE_FILE);
  return readVault() ? [...list, join(STATE_DIR, "vault.json")] : list;
}

const RESET_FILE = join(STATE_DIR, "reset.json");

/** 確認過的 reset：資料夾的識別碼（複製出去的副本不一樣），每個檔的原名、唯一的新名（都相對資料夾）與確認時的內容。 */
export interface ResetPlan { dir: string; items: { from: string; to: string; sha: string }[] }

const folderId = () => { const st = statSync(STATE_DIR, { bigint: true }); return `${st.dev}:${st.ino}`; };
const digest = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

/** 確認前算好：每個檔改成「原名.locked-日期」，已經有的或彼此撞名的加編號。 */
export function resetPlan(files: string[]): ResetPlan {
  const day = new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
  const taken = new Set<string>();
  const items = files.map((file) => {
    let to = `${file}.locked-${day}`;
    for (let n = 2; taken.has(to) || listOf(dirname(file)).includes(basename(to)); n++) to = `${file}.locked-${day}-${n}`;
    taken.add(to);
    return { from: relative(STATE_DIR, file), to: relative(STATE_DIR, to), sha: digest(file) };
  });
  return { dir: folderId(), items };
}

/**
 * 上次確認過、還沒做完的 reset。對得上就回清單，只續這份；對不上回原因，要重新確認：
 * 不是同一個資料夾、做完的那個原名又有檔、還沒做的換過內容、兩邊都不見。
 */
export function resetPending(): { plan: ResetPlan } | { stale: string } | undefined {
  if (!existsSync(RESET_FILE)) return undefined;
  let plan: ResetPlan;
  try {
    plan = JSON.parse(readFileSync(RESET_FILE, "utf8"));
    if (typeof plan.dir !== "string" || !Array.isArray(plan.items) || plan.items.some((i) => [i.from, i.to, i.sha].some((s) => typeof s !== "string"))) throw 0;
  } catch { return { stale: "上次留下的 reset 進度看不懂" }; }
  if (plan.dir !== folderId()) return { stale: "上次的 reset 進度是在別的資料夾確認的（可能是複製過來的）" };
  const why = planMismatch(plan);
  return why ? { stale: why } : { plan };
}

/** 清單跟現在的檔對不對得上：每一項只能剩原名或新名其中一個，而且內容跟確認時一樣。 */
function planMismatch(plan: ResetPlan): string | undefined {
  for (const { from, to, sha } of plan.items) {
    const [f, t] = [existsSync(join(STATE_DIR, from)), existsSync(join(STATE_DIR, to))];
    if (f && t) return `${from} 已經改名過，原名又出現了新的檔`;
    if (!f && !t) return `${from} 和它改名後的檔都不見了`;
    if (digest(join(STATE_DIR, f ? from : to)) !== sha) return f ? `${from} 在確認之後換過內容` : `${from} 改名後的 ${to} 換過內容`;
  }
  return undefined;
}

/**
 * 照確認過的清單改名，不刪任何東西。記憶體裡留的鑰匙在設定改名前清掉。
 * fresh：剛確認的，第一個改名前把清單存進 reset.json；中斷後重跑只續這份，做完才刪。回傳每個新名。
 */
export function resetVault(plan: ResetPlan, fresh: boolean): string[] {
  // 確認提示期間也可能有人改檔：動任何東西（含清暫存檔）之前再對一次
  const why = fresh && planMismatch(plan);
  if (why) throw new Error(`${why}，沒有更動任何檔案。請重新執行 reset 確認`);
  clearLeftovers();
  const cfg = readVault();
  for (const id of [cfg?.id, cfg?.old?.id]) if (id) forget(id);
  if (fresh) {
    writeFileSync(RESET_FILE + ".tmp", JSON.stringify(plan), { mode: 0o600 });
    replaceFile(RESET_FILE + ".tmp", RESET_FILE);
  }
  const done = plan.items.map(({ from, to }) => {
    const [f, t] = [join(STATE_DIR, from), join(STATE_DIR, to)];
    if (!existsSync(t)) renameSync(f, t); // 已經改好的不再碰原名
    return t;
  });
  rmSync(RESET_FILE);
  return done;
}

// ------------------------------------------------------------------ 舊的明文備份

const BACKUP_NAME = new RegExp(String.raw`^(archive\.jsonl|[0-9a-z]+\.jsonl)${BACKUP}$`);

/** 轉換前留下的明文：存檔在資料夾裡，匯入的在批次旁邊。舊到新。 */
export const plainBackups = (): string[] => [STATE_DIR, ...IMPORT_DIRS].flatMap((dir) =>
  listOf(dir).filter((f) => BACKUP_NAME.test(f) && (dir !== STATE_DIR) !== f.startsWith("archive.")).sort().map((f) => join(dir, f)));

let boot: string | undefined | null = null;
/** 這次開機的編號，重開機才會變。不用時間算：對時會讓它看起來像重開過。問不出來是 undefined。 */
export function bootId(): string | undefined {
  if (boot !== null) return boot;
  try {
    if (process.platform === "linux") return boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    const [cmd, ...args] = IS_WINDOWS
      ? [join(process.env.SystemRoot ?? "C:\\Windows", "System32", "reg.exe"), "query", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Memory Management\\PrefetchParameters", "/v", "BootId"]
      : ["/usr/sbin/sysctl", "-n", "kern.bootsessionuuid"];
    const out = execFileSync(cmd, args, { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] });
    return boot = (IS_WINDOWS ? /0x[0-9a-f]+/i.exec(out)?.[0] : out.trim()) || undefined;
  } catch {
    return boot = undefined;
  }
}

/** 在原檔旁邊留一份。同樣的內容已經留過就不再留。 */
async function keepPlain(path: string, old: Buffer): Promise<void> {
  // 先記是哪次開機留的再留：反過來的話中間斷掉，舊的紀錄會讓它被當成重開機過、提早刪掉
  if (readVault()?.plainBoot !== bootId()) await updateVault((now) => ({ ...now, plainBoot: bootId() }));
  const had = plainBackups().filter((f) => dirname(f) === dirname(path) && basename(f).startsWith(`${basename(path)}.`));
  if (had.some((f) => readFileSync(f).equals(old))) return; // 上次做到這裡中斷
  const file = `${path}.plain-backup${had.length ? `-${Date.now()}` : ""}`;
  writeFileSync(`${file}.tmp`, old, { mode: 0o600, flag: "wx", flush: true });
  renameSync(`${file}.tmp`, file);
}

/**
 * 備份裡的每一則現在的檔案都有才刪，匯入的不比第一行（改對應只動第一行），撤回的到 removed/ 找同一批。
 * auto：daemon 自動刪的，現在的檔案還要每一行都解得開。回傳刪了哪些、留下哪些。要先有鑰匙（關著的話不用）。
 */
export function dropPlain(auto = false): { dropped: string[]; kept: string[] } {
  const vault = holding();
  const result = { dropped: [] as string[], kept: [] as string[] };
  for (const backup of plainBackups()) {
    const name = basename(backup).replace(/\.plain-backup(?:-\d+)?$/, "");
    const purpose: Purpose = name === basename(ARCHIVE_FILE) ? "archive" : "import";
    const skip = purpose === "import" ? 1 : 0;
    let safe = false;
    for (const file of purpose === "archive" ? [ARCHIVE_FILE] : IMPORT_DIRS.map((dir) => join(dir, name))) {
      let rows: string[];
      try { rows = rowsOf(purpose, readFileSync(file)); } catch { continue; }
      const now = new Set<string>();
      let bad = 0;
      // 解不解得開看整份（第一行壞了整批都讀不了，明文是唯一能救的）；比內容時才略過第一行
      for (const [i, row] of rows.entries()) {
        if (i < skip) {
          if (isSealed(row) && !opens(vault!, purpose, row)) bad++;
          continue;
        }
        now.add(row);
        if (!isSealed(row)) continue;
        try { now.add(rawOf(vault!.open(purpose, row))); } catch { bad++; }
      }
      safe = (!auto || !bad) && rowsOf(purpose, readFileSync(backup)).slice(skip).every((row) => !row || now.has(row));
      break;
    }
    if (safe) rmSync(backup);
    (safe ? result.dropped : result.kept).push(backup);
  }
  return result;
}

export const NOT_WIPED = "刪掉不等於清乾淨：硬碟（尤其是 SSD）、雲端同步、檔案歷程記錄、Time Machine、快照裡都可能還有舊的明文。要徹底擋住，請用全碟加密。";

/** daemon 拿到鑰匙後、登入前叫一次：補完還沒換過來的明文，處理舊的明文備份。出錯只講，不擋啟動。 */
export async function finishMigration(): Promise<void> {
  try {
    if (!readVault()?.on || !holding()) return;
    for (const { file, changed, error } of await convertAll(true, false)) {
      if (error) console.warn(`⚠️  ${basename(file)} 還有明文，這次沒轉成，下次啟動再試：${error}`);
      else if (changed) console.log(`🔒 ${basename(file)} 補加密了 ${changed} 筆`);
    }
    const left = plainBackups();
    if (!left.length) return;
    const { plainBoot } = readVault()!;
    if (!bootId() || !plainBoot || plainBoot === bootId()) {
      if (bootId() && !plainBoot) await updateVault((now) => ({ ...now, plainBoot: bootId() }));
      const when = bootId() ? "重開機後確認都解得開，就會自動刪掉" : "這台查不出有沒有重開機，不會自動刪";
      console.warn(`⚠️  還留著開啟加密前的明文（${left.join("、")}），${when}。要現在刪，請停掉 daemon 後執行 vault-cli.ts clean`);
      return;
    }
    const { dropped, kept } = dropPlain(true);
    if (dropped.length) console.log(`🧹 已刪掉開啟加密前的明文：${dropped.join("、")}。${NOT_WIPED}`);
    if (kept.length) console.warn(`⚠️  這些明文備份沒有刪：${kept.join("、")}。可能是現在的檔案有幾行解不開，或備份裡有現在沒有的內容，請自己看過`);
  } catch (err) {
    console.warn("⚠️  檢查剩下的明文時出錯，下次啟動再試：", messageOf(err));
  }
}
