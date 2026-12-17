// 金鑰備份檔的自我檢查：npx tsx vault-backup.test.ts
//
// 只用假的鑰匙、密碼與存檔。系統保管處也是假的，不碰真的那個。

import { spawn, spawnSync } from "node:child_process";
import fs, { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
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

// failRename 開著時，換上 vault.json 的那一步丟錯，模擬硬碟滿。
let failRename = false;
const { renameSync: realRename } = fs;
fs.renameSync = (from, to) => {
  if (failRename) throw Object.assign(new Error("假的硬碟滿"), { code: "ENOSPC" });
  realRename(from, to);
};
syncBuiltinESMExports();

const logged: string[] = [];
for (const name of ["log", "warn", "error"] as const) {
  const real = console[name];
  console[name] = (...args: unknown[]) => { logged.push(args.join(" ")); real(...args); };
}

const { backupState, checkMatches, exportKey, importKey, importNotice, makeBackup, openBackup, readBackup } = await import("./vault-backup.js");
const { newKey, vaultOf } = await import("./vault-format.js");
const { loadKey, readVault, saveKey, whyNoKey, withVaultLock, writeVault } = await import("./vault-store.js");

const boot = "開機用的 假密碼 甲乙丙丁";
const pass = "備份用的 假密碼 ｔｅｓｔ";
const key = newKey();
const vault = vaultOf(key);
const archive = join(dir, "archive.jsonl");
const rows = ["一", "二", "三"].map((text, i) => JSON.stringify({ id: String(i), text: `假訊息${text}` }));
/** 狀態目錄與備份所在處的每個檔案，用來證明「沒有改任何東西」。vault.lock 是鎖，永遠是空的 */
const snapshot = () => Object.fromEntries(readdirSync(root, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile() && e.name !== "vault.lock").map((e) => join(e.parentPath, e.name)).sort().map((f) => [f, readFileSync(f, "base64")]));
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

  // 等輸入密碼時，別的視窗換了設定：停住，不把舊的蓋回去。只更新 backup，其他欄位用最新的
  const newer = await saveKey("passphrase", "別的視窗存的", key, { passphrase: boot });
  writeVault(newer);
  await refuses(() => exportKey(join(root, "e.enilkey"), pass, cfg, key), /別的視窗改過/);
  assert.equal(readVault()!.id, newer.id);
  writeVault({ ...cfg, on: false });
  await exportKey(join(root, "e.enilkey"), pass, cfg, key);
  rmSync(join(root, "e.enilkey"));
  assert.equal(readVault()!.on, false);
  writeVault(cfg);

  // 寫設定失敗：暫存檔和備份檔都清掉，設定不變
  failRename = true;
  await refuses(() => exportKey(join(root, "e.enilkey"), pass, cfg, key), /已經刪掉.*硬碟滿/);
  failRename = false;

  // ---- 寫入鎖：同一個程式、別的程式都擋得住，程式中斷會自動放開
  const tsx = import.meta.resolve("tsx");
  const child = (code: string) => spawnSync(process.execPath, ["--import", tsx, "--input-type=module", "-e",
    `const { withVaultLock } = await import("./vault-store.ts"); await withVaultLock(async () => { ${code} });`], { encoding: "utf8" });
  await withVaultLock(async () => {
    await refuses(() => importKey(good, key, "keyring"), /另一個視窗/);
    await refuses(() => exportKey(join(root, "e.enilkey"), pass, cfg, key), /另一個視窗/);
    assert.match(child("").stderr, /另一個視窗/);
  });
  assert.equal(child("console.log('拿到鎖'); process.kill(process.pid, 'SIGKILL');").stdout.trim(), "拿到鎖");
  assert.equal(child("").status, 0);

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
    // 缺欄位、型別不對是檔案壞了，不是新版，也不是密碼不對
    ...[{ v: undefined }, { v: "1" }, { v: 0 }, { kids: undefined }, { kids: vault.kid }, { kids: [] }, { kids: [1] }, { kids: [vault.kid, vault.kid] },
      { vault: undefined }, { vault: 1 }, { created: undefined }, { created: 1 }, { created: "昨天" }, { box: undefined }, { kdf: undefined },
      { kdf: { ...good.kdf, salt: [good.kdf.salt] } }, { kdf: { ...good.kdf, r: undefined } },
    ].map((change) => [JSON.stringify({ ...good, ...change }), /^檔案壞了/] as const),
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
  await refuses(() => checkMatches(key, readVault()), /沒有加密過的資料/);
  writeFileSync(archive, bare);
  writeFileSync(join(dir, "imports", "假批次.jsonl"), vault.seal("import", rows[0]) + "\n");
  mkdirSync(join(dir, "imports", "removed"));
  await refuses(() => importKey(good, newKey(), "passphrase", { passphrase: boot }), /別把鑰匙/);
  assert.equal(checkMatches(key, readVault()), 4);
  const other = "新電腦的 假密碼 子丑寅卯";
  const before = snapshot();
  const imported = await importKey(good, key, "passphrase", { passphrase: other });
  assert.notEqual(imported.id, cfg.id);
  assert.deepEqual({ on: imported.on, kid: imported.kid, backup: imported.backup }, { on: true, kid: vault.kid, backup: { kid: vault.kid, at: good.created } });
  const { [join(dir, "vault.json")]: _new, ...rest } = snapshot();
  assert.deepEqual(rest, before); // 只多了 vault.json
  const opened = vaultOf(await loadKey(readVault()!, { passphrase: other }));
  assert.deepEqual(readFileSync(archive, "utf8").trimEnd().split("\n").map((l) => opened.open("archive", l)), rows);

  // 忘記開機密碼：先說清楚會換掉舊的，匯入後舊密碼就不能用
  assert.match((await importNotice(readVault()))!, /舊的開機密碼就不能用/);
  await importKey(good, key, "passphrase", { passphrase: boot });
  await assert.rejects(loadKey(readVault()!, { passphrase: other }), /密碼不對/);
  assert.deepEqual(await loadKey(readVault()!, { passphrase: boot }), key);

  // 改用不同的保管方式；已經拿得到鑰匙就不再匯入，也不蓋掉
  rmSync(join(dir, "vault.json"));
  assert.equal(await importNotice(readVault()), undefined);
  failRename = true; // 鑰匙存好了、設定沒寫成：要說存在哪裡、編號是什麼，也不留暫存檔
  await refuses(() => importKey(good, key, "keyring").catch((err) => {
    assert(err.message.includes([...ring.keys()][0]));
    throw err;
  }), /已經存到 keyring.*硬碟滿/);
  failRename = false;
  assert.equal(readVault(), undefined);
  ring.clear();
  await importKey(good, key, "keyring");
  assert.equal(await whyNoKey(readVault()!), undefined);
  assert.deepEqual([...ring.keys()], [readVault()!.id]);
  assert.deepEqual(await loadKey(readVault()!), key);
  await refuses(() => importKey(good, key, "keyring"), /不用匯入/);
  assert.equal(ring.size, 1);
  ring.set(readVault()!.id, "壞掉");
  assert.equal((await whyNoKey(readVault()!))!.code, "locked");
  assert.match((await importNotice(readVault()))!, /現在讀不到/);
  ring.clear(); // 保管處的鑰匙不見了，用備份救回來
  await importKey(good, key, "passphrase", { passphrase: other });
  assert.deepEqual(await loadKey(readVault()!, { passphrase: other }), key);

  // 編號對得上但內容全壞；資料是另一把鑰匙的
  writeFileSync(archive, bare.toString().split("\n").map((l) => l && l.slice(0, -8) + "AAAAAAAA").join("\n"));
  rmSync(join(dir, "imports", "假批次.jsonl"));
  await refuses(() => importKey(good, key, "passphrase", { passphrase: boot }), /抽查的 3 筆都打不開/);
  // 只抽前 20 筆：第 21 筆是好的也一樣，所以只能說抽查
  const broken = bare.toString().split("\n")[0].slice(0, -8) + "AAAAAAAA\n";
  writeFileSync(archive, broken.repeat(20) + bare);
  await refuses(() => checkMatches(key, readVault()), /抽查的 20 筆都打不開/);
  // 混了兩把鑰匙：不管混在哪個檔、有沒有設定，都停住
  const foreign = vaultOf(newKey());
  const keep = readFileSync(join(dir, "vault.json"));
  for (const withCfg of [true, false]) {
    if (!withCfg) rmSync(join(dir, "vault.json"));
    writeFileSync(archive, bare + foreign.seal("archive", rows[0]) + "\n");
    await refuses(() => importKey(good, key, "passphrase", { passphrase: boot }), /混了不只一把/);
    writeFileSync(archive, bare);
    writeFileSync(join(dir, "imports", "假批次.jsonl"), foreign.seal("import", rows[0]) + "\n");
    await refuses(() => importKey(good, key, "passphrase", { passphrase: boot }), /混了不只一把/);
    rmSync(join(dir, "imports", "假批次.jsonl"));
  }
  writeFileSync(join(dir, "vault.json"), keep);
  writeFileSync(archive, rows[0] + "\n" + bare); // 還沒加密的行略過
  assert.equal(checkMatches(key, readVault()), 3);
  writeFileSync(archive, vaultOf(newKey()).seal("archive", rows[0]) + "\n");
  await refuses(() => importKey(good, key, "passphrase", { passphrase: boot }), /混了不只一把/); // 設定是這把，資料不是
  rmSync(join(dir, "vault.json"));
  await refuses(() => importKey(good, key, "passphrase", { passphrase: boot }), /別把鑰匙/);
  writeFileSync(join(dir, "vault.json"), keep);
  rmSync(archive);
  assert.equal(checkMatches(key, readVault()), 0); // 還沒有資料，只對 vault.json

  // vault.json 壞掉或太新，不能當成沒有
  const saved = readFileSync(join(dir, "vault.json"));
  for (const [content, why] of [["{", /壞了/], ["null", /壞了/], ["假的內容", /^vault.json 壞了：格式不對，或內容不完整$/], ['{"v":2}', /請更新 enil/]] as const) {
    writeFileSync(join(dir, "vault.json"), content);
    await refuses(() => readVault(), why);
  }
  writeFileSync(join(dir, "vault.json"), saved);

  // ---- 指令：沒有終端機就停住，密碼不能從參數進來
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

  // 裝成終端機，照提示回答。輸出導到檔案時不產生密碼；在終端機要先確認才顯示
  writeVault(cfg);
  // 最後一步都按 Ctrl-C：要說「已取消」、結束碼 1。看到才關掉輸入，不然分不出是 Ctrl-C 還是輸入結束
  const talk = (stdoutTTY: boolean, steps: [string, string][]) => new Promise<string>((resolve, reject) => {
    const fakeTTY = `data:text/javascript,process.stdin.isTTY=true;process.stdout.isTTY=${stdoutTTY}`;
    const p = spawn(process.execPath, ["--import", tsx, "--import", fakeTTY, "vault-cli.ts", "export-key", join(root, "d.enilkey")]);
    const timer = setTimeout(() => { p.kill(); reject(new Error("逾時")); }, 30_000);
    let out = "", errors = "", seen = 0;
    p.stdout.setEncoding("utf8").on("data", (s) => {
      out += s;
      while (steps.length && out.indexOf(steps[0][0], seen) >= 0) {
        seen = out.indexOf(steps[0][0], seen) + steps[0][0].length;
        const answer = steps.shift()![1];
        setTimeout(() => p.stdin.write(answer), 200); // 等它開始聽
      }
    });
    p.stderr.setEncoding("utf8").on("data", (s) => {
      errors += s;
      if (errors.includes("已取消")) p.stdin.end();
    });
    p.on("error", reject).on("close", (code, signal) => {
      clearTimeout(timer);
      try {
        assert.deepEqual({ left: steps.length, code, signal, errors }, { left: 0, code: 1, signal: null, errors: "已取消\n" });
        resolve(out);
      } catch (err) { reject(err); }
    });
  });
  const enter = "新密碼（直接按 Enter 幫你產生一組）：";
  const piped = await talk(false, [["開機密碼：", boot + "\n"], ["新密碼：", "\n"], ["太短", ""], ["新密碼：", "\x03"]]);
  assert(!piped.includes("產生"));
  const shown = await talk(true, [["開機密碼：", boot + "\n"], [enter, "\n"], ["(y/N) ", "n\n"], [enter, "\n"], ["(y/N) ", "y\n"], ["再輸入一次：", "\x03"]]);
  assert.equal(shown.split("幫你產生的密碼：").length, 2);
  assert(shown.indexOf("會顯示在畫面上") < shown.indexOf("幫你產生的密碼："));
  assert.deepEqual(readVault(), cfg);
  // node 太舊：還沒問密碼就說
  const oldNode = 'data:text/javascript,import m from "node:module";process.stdin.isTTY=true;m.isBuiltin=()=>false;m.syncBuiltinESMExports()';
  const old = spawnSync(process.execPath, ["--import", tsx, "--import", oldNode, "vault-cli.ts", "export-key", join(root, "d.enilkey")], { encoding: "utf8", input: "" });
  assert.deepEqual([old.status, old.stdout, old.stderr], [1, "", "這個指令要 Node 22.13 以上\n"]);
  for (const secret of [pass, boot, other, key.toString("base64url"), key.toString("hex")]) assert(!logged.join("\n").includes(secret));
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log("ok");
