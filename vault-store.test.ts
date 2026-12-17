// 鑰匙來源的自我檢查：npx tsx vault-store.test.ts
//
// 最要緊的一件事：選定的來源拿不到鑰匙時就停住，不換別的來源、不產生新鑰匙。
// Windows 與 macOS 會在真的系統保管處存一把 enil-test- 開頭的假鑰匙，結束時刪掉。
// 沒裝 @napi-rs/keyring 就跳過那一段。

import fs, { chmodSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
const dir = mkdtempSync(join(tmpdir(), "enil-vault-"));
process.env.ENIL_STATE_DIR = dir;
delete process.env.ENIL_KEY_FILE;
delete process.env.CREDENTIALS_DIRECTORY;

import assert from "node:assert";

// 假的系統保管處：store 是內容，broken 是打不開。fake 關掉就用真的。
const ring = { store: new Map<string, string>(), broken: "", lossy: false, options: undefined as unknown };
(globalThis as any).ring = ring;
let fake = true;
let sqliteLoads = 0;
let oldNode = false; // 裝成沒有 node:sqlite 的舊版
let loads = 0; // 有沒有人去載入 keyring 套件
const FAKE = "data:text/javascript," + encodeURIComponent(`export class AsyncEntry {
  constructor(service, id, options) { this.id = id; globalThis.ring.options = options; }
  #check() { if (globalThis.ring.broken) throw new Error(globalThis.ring.broken); }
  async getPassword() { this.#check(); return globalThis.ring.store.get(this.id) ?? null; }
  async setPassword(v) { this.#check(); globalThis.ring.store.set(this.id, globalThis.ring.lossy ? "壞掉" : v); }
}`);
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "node:sqlite") {
      sqliteLoads++;
      if (oldNode) throw Object.assign(new Error("No such built-in module: node:sqlite"), { code: "ERR_UNKNOWN_BUILTIN_MODULE" });
    }
    if (specifier !== "@napi-rs/keyring") return next(specifier, context);
    loads++;
    return fake ? { url: FAKE, shortCircuit: true } : next(specifier, context);
  },
});

// failCred 開著時，寫 .cred 只寫進前半就丟錯，模擬硬碟滿。
let failCred = false;
const { writeFileSync: realWrite } = fs;
fs.writeFileSync = ((f: any, data: string, ...rest: any[]) => {
  if (!failCred || !String(f).includes(".cred")) return (realWrite as any)(f, data, ...rest);
  realWrite(f, data.slice(0, data.length >> 1));
  throw new Error("ENOSPC");
}) as any;
syncBuiltinESMExports();

const { keyId, newKey } = await import("./vault-format.js");
const { diskRelation, loadKey, readKeyFile, recommend, saveKey, storeFrom, withVaultLock, tooOpen, VaultError } = await import("./vault-store.js");
type Config = Awaited<ReturnType<typeof saveKey>>;

const posix = process.platform !== "win32";
const key = newKey();
const text = key.toString("base64");
const pass = "這是一組只給測試用的假密碼";
const PATH = process.env.PATH;

/** 一定要失敗，原因分類正確，而且訊息裡沒有鑰匙與密碼 */
async function fails(run: () => unknown, code: string, why = /./) {
  await assert.rejects(async () => run(), (err: any) => {
    assert(err instanceof VaultError, inspect(err));
    assert.equal(err.code, code, err.message);
    assert.match(err.message, why);
    for (const secret of [text, key.toString("hex"), pass]) assert(!inspect(err).includes(secret));
    return true;
  });
}
const cfg = (store: string, more = {}) => ({ v: 1, id: "t", kid: keyId(key), store, on: true, ...more }) as Config;

try {
  // ---- keyring
  assert.equal(loads, 0); // 只是載入 vault-store 不會載入套件
  // sqlite 也是上鎖才載入；node 太舊時說要哪一版，而且什麼都還沒做
  assert.equal(sqliteLoads, 0);
  oldNode = true;
  await assert.rejects(withVaultLock(async () => assert.fail("沒拿到鎖就做事了")), /^Error: 這個指令要 Node 22\.13 以上$/);
  oldNode = false;
  assert.equal(await withVaultLock(async () => "做了"), "做了");
  assert.equal(sqliteLoads, 2);
  const saved = await saveKey("keyring", "t", key);
  assert.deepEqual(saved, { v: 1, id: "t", kid: keyId(key), store: "keyring", on: false });
  assert.deepEqual(await loadKey(saved), key);
  assert.deepEqual(ring.options, { linux: { store: "secret-service" } }); // 不會退到 keyutils
  await fails(() => saveKey("keyring", "t", newKey()), "locked", /不覆蓋/);
  assert.deepEqual(await loadKey(saved), key);
  ring.store.set("t", newKey().toString("base64"));
  await fails(() => loadKey(saved), "missing", /另一把鑰匙/);
  ring.store.set("t", "亂寫的");
  await fails(() => loadKey(saved), "locked", /不是 enil 的鑰匙/);
  await fails(() => loadKey({ ...saved, v: 2 } as any), "locked", /請更新 enil/);
  // 存進去但讀回來不對：要講已經寫入、是哪一個
  ring.lossy = true;
  await fails(() => saveKey("keyring", "寫壞的", key), "locked", /已經寫入 keyring（id 寫壞的），但還沒驗證成功/);
  ring.lossy = false;
  // 長度不對：每種來源都在寫入前就擋
  const size = ring.store.size;
  for (const store of ["keyring", "systemd", "passphrase"] as const) {
    await assert.rejects(saveKey(store, "短的", Buffer.alloc(1), { passphrase: pass }), /長度不對/);
  }
  assert.equal(ring.store.size, size);

  // ---- passphrase
  const withPass = await saveKey("passphrase", "t", key, { passphrase: pass });
  assert(!JSON.stringify(withPass).includes(pass) && !JSON.stringify(withPass).includes(text));
  assert.deepEqual(await loadKey(withPass, { passphrase: pass }), key);
  await fails(() => loadKey(withPass, { passphrase: pass + "錯" }), "need-passphrase", /密碼不對/);
  await fails(() => loadKey({ ...withPass, id: "別的" }, { passphrase: pass }), "need-passphrase");
  // 格式壞掉不是密碼錯：不要讓人一直重打密碼
  await fails(() => loadKey({ ...withPass, wrapped: { ...withPass.wrapped!, box: "壞的" } }, { passphrase: pass }), "locked", /格式不對/);
  await assert.rejects(saveKey("passphrase", "t", key, { passphrase: "太短" }), /太短/);

  // ---- file
  const file = join(dir, "enil-key");
  if (posix) {
    writeFileSync(file, text + "\n", { mode: 0o600 });
    process.env.ENIL_KEY_FILE = file;
    assert.deepEqual(await loadKey(cfg("file"), { acceptSameDisk: true }), key);
    await fails(() => loadKey(cfg("file")), "locked", /同一顆硬碟/);
    for (const mode of [0o640, 0o604, 0o620]) {
      chmodSync(file, mode);
      await fails(() => readKeyFile({ acceptSameDisk: true }), "locked", /權限太寬/);
    }
    // 自己把 CREDENTIALS_DIRECTORY 指到一般資料夾：照 0600 檢查，不放寬
    delete process.env.ENIL_KEY_FILE;
    process.env.CREDENTIALS_DIRECTORY = dir;
    chmodSync(file, 0o440);
    await fails(() => readKeyFile({ acceptSameDisk: true }), "locked", /權限太寬/);
    chmodSync(file, 0o600);
    assert.deepEqual(await loadKey(cfg("file"), { acceptSameDisk: true }), key);
    writeFileSync(file, text.slice(0, -4));
    await fails(() => readKeyFile({ acceptSameDisk: true }), "locked", /不是 enil 的鑰匙/);
    rmSync(file);
    delete process.env.CREDENTIALS_DIRECTORY;
    process.env.ENIL_KEY_FILE = dir;
    await fails(() => readKeyFile({ acceptSameDisk: true }), "locked", /不是一般檔案/);
  } else {
    process.env.ENIL_KEY_FILE = file;
    writeFileSync(file, text);
    await fails(() => readKeyFile({ acceptSameDisk: true }), "locked", /Windows/);
  }

  // 真的 systemd 位置才允許 0440。那裡只有 root 能建檔，這裡只驗判斷本身。
  const cred = "/run/credentials/enil.service/enil-key";
  assert.deepEqual([0o400, 0o440, 0o444, 0o460].map((m) => tooOpen(cred, m)), [false, false, true, true]);
  for (const path of ["/tmp/run/credentials/x/enil-key", "/run/credentials-x/enil-key"]) assert(tooOpen(path, 0o440));

  assert.equal(diskRelation(dir, tmpdir()), "same");
  if (process.platform === "linux") assert.equal(diskRelation("/dev/shm", "/proc"), "different"); // 記憶體檔
  if (posix) assert.equal(process.platform === "linux" ? diskRelation("/proc", "/sys") : diskRelation("/dev", dir), "unknown");

  // ---- systemd：用假的指令確認鑰匙不放在參數裡。真的 systemd 要在 Linux 上另外跑。
  if (posix) {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "systemd-creds"), `#!/bin/sh\necho "$@" >> "${dir}/args"\nexec cat\n`, { mode: 0o755 });
    process.env.PATH = `${bin}:${PATH}`;
    const bySystemd = await saveKey("systemd", "t", key);
    assert.deepEqual(await loadKey(bySystemd), key);
    await fails(() => saveKey("systemd", "t", newKey()), "locked", /不覆蓋/);
    assert.deepEqual(await loadKey(bySystemd), key);
    // 上次放好正式檔、還沒刪暫存檔就中斷：兩個名稱是同一份。再存一次不能動到原本的鑰匙
    const left = join(dir, "key-t.cred.tmp");
    linkSync(join(dir, "key-t.cred"), left);
    await fails(() => saveKey("systemd", "t", newKey()), "locked", /不覆蓋/);
    assert.deepEqual(await loadKey(bySystemd), key);
    rmSync(left);
    failCred = true;
    await fails(() => saveKey("systemd", "滿了", key), "locked", /寫不進去/);
    failCred = false;
    assert.deepEqual(readdirSync(dir).filter((f) => f.includes(".cred")), ["key-t.cred"]); // 沒有殘檔
    assert.deepEqual(await loadKey(await saveKey("systemd", "滿了", key)), key); // 可以直接重試
    assert(!readFileSync(join(dir, "args"), "utf8").includes(text));
    writeFileSync(join(bin, "systemd-creds"), "#!/bin/sh\necho 解不開 >&2\nexit 1\n");
    await fails(() => loadKey(bySystemd), "locked", /解不開/);
    writeFileSync(join(bin, "systemd-creds"), "#!/bin/sh\nexec sleep 60\n");
    await fails(() => loadKey(bySystemd), "locked", /10 秒沒有回應/);
    process.env.PATH = PATH;
  }

  // ---- 選定的來源失敗時，別的來源都好好的也不去用，也不產生新鑰匙
  const good = () => {
    ring.store.set("t", text);
    ring.broken = "";
    if (posix) writeFileSync(file, text, { mode: 0o600 });
    process.env.ENIL_KEY_FILE = file;
  };
  const others = { acceptSameDisk: true, passphrase: pass };
  const { wrapped } = withPass;
  const snapshot = () => JSON.stringify([[...ring.store], readdirSync(dir)]);
  const stops = async (c: Config, opts: object, code: string) => {
    const before = snapshot();
    await fails(() => loadKey(c, opts), code);
    assert.equal(snapshot(), before);
  };
  good();
  ring.store.clear();
  await stops(cfg("keyring", { wrapped }), others, "missing"); // 保管處說沒有
  good();
  ring.broken = "collection is locked";
  await stops(cfg("keyring", { wrapped }), others, "locked"); // 打不開
  good();
  loads = 0;
  await stops(cfg("systemd", { id: "沒有", wrapped }), others, "missing");
  writeFileSync(join(dir, "key-壞的.cred"), "壞的");
  await stops(cfg("systemd", { id: "壞的", wrapped }), others, "locked");
  mkdirSync(join(dir, "key-讀不了.cred")); // 檔案在但讀不了，不能說成沒有
  await stops(cfg("systemd", { id: "讀不了", wrapped }), others, "locked");
  process.env.ENIL_KEY_FILE = join(dir, "沒有這個檔");
  await stops(cfg("file", { wrapped }), others, posix ? "missing" : "locked");
  delete process.env.ENIL_KEY_FILE;
  await stops(cfg("file", { wrapped }), others, "missing");
  good();
  await stops(cfg("passphrase"), others, "missing");
  await stops(cfg("passphrase", { wrapped }), { acceptSameDisk: true }, "need-passphrase");
  await stops(cfg("passphrase", { wrapped }), { passphrase: "錯的密碼錯的密碼錯的密碼" }, "need-passphrase");
  assert.equal(loads, 0); // 不是選 keyring 就不載入套件
  delete process.env.ENIL_KEY_FILE;

  // ---- 選哪一種
  assert.throws(() => storeFrom(undefined, false), /--store/);
  assert.equal(storeFrom(undefined, true), undefined); // 有終端機：由人決定
  assert.equal(storeFrom("systemd", false), "systemd");
  assert.throws(() => storeFrom("keyutils", true), /不認得/);

  const host = { platform: "linux", secretService: false, linger: true, systemd: 259, userCreds: true, tpm: false, keyFile: false };
  const advice = (more: object) => recommend({ ...host, ...more });
  assert.equal(advice({ platform: "win32" }).store, "keyring");
  assert.equal(advice({ platform: "darwin" }).store, "keyring");
  assert.equal(advice({ secretService: true, linger: false }).store, "keyring");
  assert.equal(advice({ secretService: true }).store, "systemd"); // 開了 linger：開機時桌面還沒解鎖
  assert.equal(advice({}).store, "systemd");
  assert.match(advice({}).text, /沒有 TPM：硬碟被拿走時擋不住/);
  assert.match(advice({ tpm: true }).text, /硬碟被拿走時擋得住/);
  for (const systemd of [250, 255]) {
    const a = advice({ systemd, userCreds: false });
    assert.equal(a.store, "file");
    assert.match(a.text, /系統服務[^]*sudo[^]*passphrase/); // 做法 C 與 D
  }
  assert.equal(advice({ systemd: 249, userCreds: false }).store, "passphrase");
  assert.match(advice({ systemd: 249, userCreds: false }).text, /249 太舊/);
  assert.equal(advice({ systemd: undefined, userCreds: false }).store, "passphrase");
  assert.equal(advice({ userCreds: false }).store, "passphrase");

  // ---- 真的系統保管處：另一個程序也拿得到同一把
  fake = false;
  const keyring = process.platform === "linux" ? undefined : await import("@napi-rs/keyring").catch(() => undefined);
  if (!keyring) console.log("跳過：真的系統保管處（Linux，或沒裝 @napi-rs/keyring）");
  else {
    const id = `enil-test-${randomUUID()}`;
    const item = new keyring.Entry("enil", id);
    try {
      const real = await saveKey("keyring", id, key);
      const code = `import("./vault-store.ts").then((m) => m.loadKey(${JSON.stringify(real)})).then(() => console.log("same"))`;
      const out = execFileSync(process.execPath, ["--import", "tsx", "-e", code], { encoding: "utf8" });
      assert.equal(out.trim(), "same");
    } finally {
      if (item.getPassword() === text) item.deletePassword(); // 只刪自己存進去的
    }
    assert.equal(item.getPassword(), null);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log("ok");
