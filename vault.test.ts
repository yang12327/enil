// 加密開著時各個檔案怎麼讀寫的自我檢查：npx tsx vault.test.ts
//
// 只用假的鑰匙與假資料。系統保管處是假的，不碰真的那個。每個情境開一個新的 process：鑰匙只在載入時讀一次。
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert";

const SECRET = "搜得到就是外洩";
const PASS = "開機用的 假密碼 甲乙丙丁";
const RUN_DIR = process.platform === "linux" && existsSync(`/run/user/${process.getuid!()}`);
const scenario = process.argv[2];
const dir = process.env.ENIL_STATE_DIR!;
const at = (f: string) => join(dir, f);
const msg = (id: string, text = SECRET) => ({ id, chat: "c1", from: "u1", fromName: SECRET, text, time: Number(id), contentType: "NONE" }) as any;
const snapshot = () => Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name)).sort().map((f) => [f, readFileSync(f, "base64")]));
const locked = (code: string) => (err: any) => { assert.equal(err.code, code, err.message); return true; };

if (!scenario) {
  for (const name of ["off", "on", "mixed", "missing", "nokey", "broken", "passphrase", "noremember", "cli"]) {
    const state = mkdtempSync(join(tmpdir(), "enil-vault-"));
    const env: NodeJS.ProcessEnv = { ...process.env, ENIL_STATE_DIR: state };
    const r = spawnSync(process.execPath, ["--import", "tsx", import.meta.filename, name], { env, encoding: "utf8", timeout: 120_000 });
    rmSync(state, { recursive: true, force: true });
    console.log(r.status === 0 ? "過　" : "沒過", name, r.status === 0 ? "" : r.stdout + r.stderr);
    if (r.status !== 0) process.exitCode = 1;
  }
  if (!process.exitCode) console.log(`vault ok（${RUN_DIR ? "有" : "沒有"}記憶體檔案系統）`);
} else {
  let loaded = 0;
  const ring: Map<string, string> = (globalThis as any).ring = new Map();
  (globalThis as any).onRing = () => loaded++;
  const FAKE = "data:text/javascript," + encodeURIComponent(`onRing(); export class AsyncEntry {
    constructor(service, id) { this.id = id; }
    async getPassword() { return ring.get(this.id) ?? null; }
    async setPassword(v) { ring.set(this.id, v); }
  }`);
  registerHooks({ resolve: (name, context, next) => name === "@napi-rs/keyring" ? { url: FAKE, shortCircuit: true } : next(name, context) });

  const { newKey, vaultOf } = await import("./vault-format.js");
  const { saveKey, writeVault } = await import("./vault-store.js");
  const key = newKey();
  const mine = vaultOf(key);
  if (!["off", "missing", "broken"].includes(scenario)) {
    const store = ["passphrase", "noremember", "cli"].includes(scenario) ? "passphrase" : "keyring";
    writeVault({ ...await saveKey(store, "test", key, { passphrase: PASS }), on: true });
  }
  if (scenario === "broken") writeFileSync(at("vault.json"), "{");
  const files = async () => ({
    ...await import("./vault.js"), ...await import("./archive.js"), ...await import("./state-file.js"),
    ...await import("./storage.js"), ...await import("./catchup.js"), ...await import("./search.js"),
  });
  const state = () => ({
    me: { mid: "u0", displayName: SECRET }, updatedAt: 7, login: { status: "ok" },
    chats: [{ mid: "c1", name: SECRET, unread: 3, lastText: SECRET, lastFrom: SECRET }],
    vip: [{ id: "1", chat: "c1", name: SECRET, from: SECRET, text: SECRET, time: 1 }],
    missing: [{ chat: "c1", name: SECRET, from: 1, to: 2 }],
  }) as any;
  /** 把每個檔案都寫一遍。 */
  const writeAll = async (f: Awaited<ReturnType<typeof files>>) => {
    f.appendArchive(msg("1"));
    await new f.SafeFileStorage(at("storage.json")).set("refreshToken", SECRET);
    f.writeStateFile(state());
    f.saveVip(state().vip);
    new f.Backlog(at("catchup.json")).begin(new Map([[SECRET, { time: 1, id: "1" }]]), new Set());
  };

  if (scenario === "off") {
    const f = await files();
    assert.equal(await f.openVault(), undefined);
    assert.deepEqual(f.vaultState(), { status: "off" });
    await writeAll(f);
    assert.equal(readFileSync(at("archive.jsonl"), "utf8"), JSON.stringify(msg("1")) + "\n");
    assert.equal(readFileSync(at("storage.json"), "utf8"), JSON.stringify({ refreshToken: SECRET }));
    assert.equal(readFileSync(at("state.json"), "utf8"), JSON.stringify(state(), null, 2));
    assert.deepEqual(f.loadVip(), state().vip);
    assert(readFileSync(at("catchup.json"), "utf8").includes(SECRET));
    assert(!existsSync(at("state.enc")));
    assert.equal(loaded, 0, "沒開加密卻載入了系統保管處");
  } else if (scenario === "on") {
    const f = await files();
    // 還沒拿鑰匙：讀寫都丟錯，不會寫成明文
    assert.throws(() => f.appendArchive(msg("1")), locked("locked"));
    assert.throws(() => f.saveVip([]), locked("locked"));
    assert(!existsSync(at("archive.jsonl")));
    assert.equal(await f.openVault(), undefined);
    assert.equal(f.vaultState().status, "ok");
    assert.equal(f.vaultState().backup, "none");
    await writeAll(f);
    for (const [file, b64] of Object.entries(snapshot())) assert(!Buffer.from(b64, "base64").includes(SECRET), `${file} 有明文`);
    // 讀回來跟寫進去的一樣
    assert.deepEqual(f.readArchive().map((l) => JSON.parse(l)), [msg("1")]);
    assert.equal(f.searchArchive(f.readArchive(), SECRET).total, 1);
    assert.equal(await new f.SafeFileStorage(at("storage.json")).get("refreshToken"), SECRET);
    assert.deepEqual(f.loadVip(), state().vip);
    if (f.stateHidden()) {
      const s = JSON.parse(readFileSync(at("state.json"), "utf8"));
      assert.deepEqual([s.updatedAt, s.login.status, s.chats[0].unread, s.vip.length, s.chats[0].name], [7, "ok", 3, 1, "內容已加密，請改用 cli.ts state"]);
    } else {
      assert(lstatSync(at("state.json")).isSymbolicLink());
      const { vault, ...rest } = JSON.parse(readFileSync(at("state.json"), "utf8"));
      assert.deepEqual(rest, state());
      assert.equal(vault.status, "ok");
      assert.equal(statSync(at("state.json")).mode & 0o777, 0o600);
    }
    if (RUN_DIR) assert.equal(f.stateHidden(), false, "這台該有記憶體檔案系統");
  } else if (scenario === "mixed") {
    const other = vaultOf(newKey());
    const rows = [JSON.stringify(msg("1")), mine.seal("archive", JSON.stringify(msg("2"))), other.seal("archive", "{}"), "enil2.k.x", mine.seal("archive", "x").slice(0, 30), '{"id":"3"'];
    writeFileSync(at("archive.jsonl"), rows.join("\n"));
    const f = await files();
    assert.equal(await f.openVault(), undefined);
    assert.equal(f.searchArchive(f.readArchive(), SECRET).total, 2);
    assert.equal(f.unreadableLines(), 3);
    // 再存一則：原本的每一行都還在，不動它
    f.appendArchive(msg("4"));
    assert.deepEqual(readFileSync(at("archive.jsonl"), "utf8").split("\n").slice(0, 6), rows);
    assert.equal(f.searchArchive(f.readArchive(), SECRET).total, 3);
    // 憑證是別把鑰匙加密的：要報錯，不能當成沒登入過，也不能蓋掉
    writeFileSync(at("storage.json"), other.seal("storage", "{}"));
    const before = snapshot();
    const storage = new f.SafeFileStorage(at("storage.json"));
    await assert.rejects(async () => storage.get("refreshToken"), locked("locked"));
    await assert.rejects(async () => storage.set("x", "y"), locked("locked"));
    assert.deepEqual(snapshot(), before);
  } else if (scenario === "missing" || scenario === "nokey" || scenario === "broken") {
    writeFileSync(at("archive.jsonl"), mine.seal("archive", JSON.stringify(msg("1"))) + "\n");
    writeFileSync(at("storage.json"), mine.seal("storage", "{}"));
    writeFileSync(at("state.enc"), mine.seal("state", "[]"));
    if (scenario === "nokey") ring.clear();
    if (process.platform !== "win32") chmodSync(at("storage.json"), 0o600);
    const before = snapshot();
    const f = await files();
    const code = scenario === "broken" ? "locked" : "missing";
    assert.equal((await f.openVault())?.code, code);
    const { status, since } = f.vaultState();
    assert.equal(status, code);
    assert(since);
    assert.throws(() => f.readArchive(), locked(code));
    assert.throws(() => f.appendArchive(msg("2")), locked(code));
    assert.throws(() => f.saveVip([]), locked(code));
    const storage = new f.SafeFileStorage(at("storage.json"));
    await assert.rejects(async () => storage.get("x"), locked(code));
    await assert.rejects(async () => storage.clear(), locked(code));
    assert.deepEqual(snapshot(), before);
    if (scenario === "nokey") { // 保管處晚一點才好：再試就拿得到
      ring.set("test", key.toString("base64"));
      assert.equal(await f.openVault(), undefined);
      assert.equal(f.readArchive().length, 1);
    }
  } else if (scenario === "passphrase" || scenario === "noremember") {
    const f = await files();
    assert.equal((await f.openVault())?.code, "need-passphrase");
    const { since } = f.vaultState();
    assert.match((await f.openVault({ passphrase: "打錯的" }))!.message, /密碼/);
    assert.deepEqual([f.vaultState().status, f.vaultState().since], ["need-passphrase", since], "打錯密碼不改變狀態");
    const remember = scenario === "passphrase";
    assert.equal(await f.openVault({ passphrase: PASS, remember }), undefined);
    const memory = !f.stateHidden();
    assert.equal(f.remembered(), remember && memory);
    if (RUN_DIR) assert(memory);
    // 重開：另一個 process 不用輸入；清掉記憶體檔案（重開機）就要
    const again = () => spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
      'const v = await import("./vault.ts"); console.log((await v.openVault())?.code ?? "ok");'], { encoding: "utf8", cwd: import.meta.dirname }).stdout.trim();
    assert.equal(again(), remember && memory ? "ok" : "need-passphrase");
    const file = f.memoryFile("key");
    if (file) rmSync(file, { force: true });
    assert.equal(again(), "need-passphrase");
    assert(!Object.values(snapshot()).some((b) => Buffer.from(b, "base64").includes(key.toString("base64"))), "鑰匙寫到硬碟上了");
  } else if (scenario === "cli") {
    // daemon 沒開、又沒有鑰匙：不能印出空的
    writeFileSync(at("archive.jsonl"), mine.seal("archive", JSON.stringify(msg("1"))) + "\n");
    for (const args of [["archive"], ["search", "外洩"]]) {
      const r = spawnSync(process.execPath, ["--import", "tsx", "cli.ts", ...args], { encoding: "utf8", cwd: import.meta.dirname });
      assert.equal(r.status, 1);
      assert.match(r.stdout + r.stderr, /存檔已加密，讀不了/);
    }
    const r = spawnSync(process.execPath, ["--import", "tsx", "vault-cli.ts", "unlock"], { encoding: "utf8", cwd: import.meta.dirname });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /終端機/);
  }
}
