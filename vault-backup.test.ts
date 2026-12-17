// 金鑰備份檔的自我檢查：npx tsx vault-backup.test.ts
//
// 只用假的鑰匙、密碼與存檔。系統保管處也是假的，不碰真的那個。

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
const root = mkdtempSync(join(tmpdir(), "enil-backup-"));
const dir = join(root, "state");
mkdirSync(join(dir, "imports"), { recursive: true });
process.env.ENIL_STATE_DIR = dir;

import assert from "node:assert";

const ring: Map<string, string> = (globalThis as any).ring = new Map();
const FAKE = "data:text/javascript," + encodeURIComponent(`export class AsyncEntry {
  constructor(service, id) { this.id = id; }
  async getPassword() { return ring.get(this.id) ?? null; }
  async setPassword(v) { ring.set(this.id, v); }
}`);
registerHooks({ resolve: (name, context, next) => name === "@napi-rs/keyring" ? { url: FAKE, shortCircuit: true } : next(name, context) });

const logged: string[] = [];
for (const name of ["log", "warn", "error"] as const) {
  const real = console[name];
  console[name] = (...args: unknown[]) => { logged.push(args.join(" ")); real(...args); };
}

const { backupState, checkMatches, exportKey, importKey, makeBackup, openBackup, readBackup } = await import("./vault-backup.js");
const { newKey, vaultOf } = await import("./vault-format.js");
const { loadKey, readVault, saveKey, writeVault } = await import("./vault-store.js");

const boot = "開機用的 假密碼 甲乙丙丁";
const pass = "備份用的 假密碼 ｔｅｓｔ";
const key = newKey();
const vault = vaultOf(key);
const archive = join(dir, "archive.jsonl");
const rows = ["一", "二", "三"].map((text, i) => JSON.stringify({ id: String(i), text: `假訊息${text}` }));
/** 狀態目錄與備份所在處的每個檔案，用來證明「沒有改任何東西」 */
const snapshot = () => Object.fromEntries(readdirSync(root, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name)).sort().map((f) => [f, readFileSync(f, "base64")]));
async function refuses(run: () => unknown, why: RegExp) {
  const before = snapshot();
  await assert.rejects(async () => run(), (err: Error) => {
    assert.match(err.message, why);
    for (const secret of [pass, boot, key.toString("base64url"), key.toString("base64"), key.toString("hex")]) assert(!String(err.stack).includes(secret));
    return true;
  });
  assert.deepEqual(snapshot(), before);
}

try {
  // ---- 匯出：讀回來一模一樣，並記下備份過哪一把
  assert.equal(readVault(), undefined);
  const cfg = { ...await saveKey("passphrase", "假的編號", key, { passphrase: boot }), on: true };
  writeVault(cfg);
  writeFileSync(archive, rows.map((r) => vault.seal("archive", r) + "\n").join(""));
  assert.equal(backupState(readVault()!), "none");
  const file = join(root, "備份.enilkey");
  await exportKey(file, pass, cfg, key);
  const good = readBackup(file);
  assert.deepEqual(await openBackup(good, pass), key);
  assert.deepEqual(await openBackup(good, "備份用的 假密碼 test"), key); // 換輸入法也打得開
  assert.equal(backupState(readVault()!), "ok");
  assert.equal(backupState({ ...readVault()!, kid: "換過鑰匙" }), "outdated");
  assert.deepEqual(await loadKey(readVault()!, { passphrase: boot }), key); // 原本的設定沒有弄壞
  const second = JSON.parse(await makeBackup(pass, key, cfg.id));
  assert.notEqual(second.kdf.salt, good.kdf.salt); // 每次都重新產生
  assert.notEqual(second.box, good.box);

  // 檔案裡搜不到密碼和主鑰
  for (const text of Object.values(snapshot()).map((b) => Buffer.from(b, "base64"))) {
    for (const secret of [pass, pass.normalize("NFKC"), boot, key, key.toString("base64url"), key.toString("base64"), key.toString("hex")]) assert(!text.includes(secret));
  }

  // 不覆蓋、不放在自己的資料夾、密碼不合格：都不留下檔案
  await refuses(() => exportKey(file, pass, cfg, key), /EEXIST/);
  await refuses(() => exportKey(join(dir, "a.enilkey"), pass, cfg, key), /資料夾裡/);
  await refuses(() => exportKey(join(dir, "imports", "..", "imports", "a.enilkey"), pass, cfg, key), /資料夾裡/);
  await refuses(() => exportKey(join(root, "b.enilkey"), "太短", cfg, key), /太短/);
  mkdirSync(join(root, "..state")); // 名字像上一層，其實是旁邊的資料夾
  await exportKey(join(root, "..state", "c.enilkey"), pass, cfg, key);
  rmSync(join(root, "..state"), { recursive: true });

  // ---- 錯的密碼、改過、截斷、看不懂的檔
  await refuses(() => openBackup(good, pass + "錯"), /密碼不對/);
  for (const change of [{ vault: "別的" }, { kids: ["00000000"] }, { created: "2020-01-01T00:00:00Z" }, { box: "A" + good.box.slice(1) === good.box ? "B" + good.box.slice(1) : "A" + good.box.slice(1) },
    { kdf: { ...good.kdf, salt: "A".repeat(22) } }]) {
    await refuses(() => openBackup({ ...good, ...change }, pass), /密碼不對，或檔案被改過/);
  }
  const odd = join(root, "壞的.enilkey");
  const text = readFileSync(file, "utf8");
  for (const [content, why] of [
    [text.slice(0, -20), /不完整/], ["", /不完整/], ["null", /不是 enil/], ["{}", /不是 enil/],
    [JSON.stringify({ ...good, box: good.box.slice(0, 40) }), /格式不對/],
    [JSON.stringify({ ...good, v: 2 }), /請更新 enil/],
    [JSON.stringify({ ...good, kids: ["a", "b"] }), /請更新 enil/],
    [JSON.stringify({ ...good, kdf: { ...good.kdf, N: 2 ** 24 } }), /參數/],
    [text + " ".repeat(5000), /太大/],
  ] as const) {
    writeFileSync(odd, content);
    await refuses(() => readBackup(odd), why);
  }
  rmSync(odd);

  // ---- 匯入：這台本來就拿不到鑰匙時才做
  await refuses(() => importKey(good, newKey(), "passphrase", { passphrase: boot }), /別把鑰匙/);

  // 換到新電腦：只帶存檔與匯入的資料
  rmSync(join(dir, "vault.json"));
  const bare = readFileSync(archive);
  rmSync(archive);
  await refuses(() => checkMatches(key), /沒有加密過的資料/);
  writeFileSync(archive, bare);
  writeFileSync(join(dir, "imports", "假批次.jsonl"), vault.seal("import", rows[0]) + "\n");
  mkdirSync(join(dir, "imports", "removed"));
  await refuses(() => importKey(good, newKey(), "passphrase", { passphrase: boot }), /別把鑰匙/);
  assert.equal(checkMatches(key), 4);
  const other = "新電腦的 假密碼 子丑寅卯";
  const before = snapshot();
  const imported = await importKey(good, key, "passphrase", { passphrase: other });
  assert.notEqual(imported.id, cfg.id);
  assert.deepEqual({ on: imported.on, kid: imported.kid, backup: imported.backup }, { on: true, kid: vault.kid, backup: { kid: vault.kid, at: good.created } });
  const { [join(dir, "vault.json")]: _new, ...rest } = snapshot();
  assert.deepEqual(rest, before); // 只多了 vault.json
  const opened = vaultOf(await loadKey(readVault()!, { passphrase: other }));
  assert.deepEqual(readFileSync(archive, "utf8").trimEnd().split("\n").map((l) => opened.open("archive", l)), rows);

  // 改用不同的保管方式；已經拿得到鑰匙就不再匯入，也不蓋掉
  rmSync(join(dir, "vault.json"));
  await importKey(good, key, "keyring");
  assert.deepEqual([...ring.keys()], [readVault()!.id]);
  assert.deepEqual(await loadKey(readVault()!), key);
  await refuses(() => importKey(good, key, "keyring"), /不用匯入/);
  assert.equal(ring.size, 1);
  ring.clear(); // 保管處的鑰匙不見了，用備份救回來
  await importKey(good, key, "passphrase", { passphrase: other });
  assert.deepEqual(await loadKey(readVault()!, { passphrase: other }), key);

  // 編號對得上但內容全壞；資料是另一把鑰匙的
  writeFileSync(archive, bare.toString().split("\n").map((l) => l && l.slice(0, -8) + "AAAAAAAA").join("\n"));
  rmSync(join(dir, "imports", "假批次.jsonl"));
  await refuses(() => importKey(good, key, "passphrase", { passphrase: boot }), /一行都解不開/);
  writeFileSync(archive, vaultOf(newKey()).seal("archive", rows[0]) + "\n");
  await refuses(() => importKey(good, key, "passphrase", { passphrase: boot }), /別把鑰匙/);
  rmSync(archive);
  assert.equal(checkMatches(key), 0); // 還沒有資料，只對 vault.json

  // vault.json 壞掉或太新，不能當成沒有
  const saved = readFileSync(join(dir, "vault.json"));
  for (const [content, why] of [["{", /讀不了/], ["null", /讀不了/], ['{"v":2}', /請更新 enil/]] as const) {
    writeFileSync(join(dir, "vault.json"), content);
    await refuses(() => readVault(), why);
  }
  writeFileSync(join(dir, "vault.json"), saved);

  // ---- 指令：沒有終端機就停住，密碼不能從參數進來
  const tsx = import.meta.resolve("tsx");
  const cli = (...args: string[]) => {
    const r = spawnSync(process.execPath, ["--import", tsx, "vault-cli.ts", ...args], { encoding: "utf8", input: `${pass}\n${pass}\n`, env: { ...process.env, ENIL_PASSPHRASE: pass } });
    return [r.status, r.stderr + r.stdout] as const;
  };
  const was = snapshot();
  for (const args of [["export-key", join(root, "d.enilkey")], ["import-key", file]]) {
    const [status, out] = cli(...args);
    assert.equal(status, 1);
    assert.match(out, /終端機/);
  }
  for (const args of [[], ["export-key"], ["export-key", "a", pass], ["export-key", "a", "--store", "keyring"], ["rotate", "a"]]) {
    const [status, out] = cli(...args);
    assert.equal(status, 2);
    assert(!out.includes(pass));
  }
  assert.deepEqual(snapshot(), was);
  for (const secret of [pass, boot, other, key.toString("base64url"), key.toString("hex")]) assert(!logged.join("\n").includes(secret));
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log("ok");
