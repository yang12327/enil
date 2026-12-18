// 加密開著時各個檔案怎麼讀寫的自我檢查：npx tsx vault.test.ts
//
// 只用假的鑰匙與假資料。系統保管處是假的，不碰真的那個。每個情境開一個新的 process：鑰匙只在載入時讀一次。
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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
  for (const name of ["off", "on", "mixed", "imports", "importslocked", "missing", "nokey", "broken", "passphrase", "noremember", "cli", "unsure", "badcred", "badvip", "stale"]) {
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
  if (!["off", "missing", "broken", "unsure", "stale"].includes(scenario)) {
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
    // 沒有存檔、或整份明文，也要先有鑰匙
    assert.throws(() => f.readArchive(), locked("locked"));
    writeFileSync(at("archive.jsonl"), JSON.stringify(msg("1")) + "\n");
    assert.throws(() => f.readArchive(), locked("locked"));
    rmSync(at("archive.jsonl"));
    assert.equal(await f.openVault(), undefined);
    assert.equal(f.vaultState().status, "ok");
    assert.equal(f.vaultState().backup, "none");
    await writeAll(f);
    for (const [file, b64] of Object.entries(snapshot())) assert(!Buffer.from(b64, "base64").includes(SECRET), `${file} 有明文`);
    // 讀回來跟寫進去的一樣
    assert.deepEqual(f.readArchive().map((l) => JSON.parse(l)), [msg("1")]);
    assert.equal(f.searchArchive(f.latest(f.readArchive()), SECRET).total, 1);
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
    assert.equal(f.searchArchive(f.latest(f.readArchive()), SECRET).total, 2);
    assert.equal(f.unreadableLines(), 3);
    // 有解不開的行：完整備份停下來講幾行，txt 匯出照給但講出來
    const I = await import("./imports.js");
    assert.throws(() => I.backupContent(), /3 行解不開/);
    assert.equal(I.exportMessages().unreadable, 4); // 解不開的 3 行，加上一行壞掉的明文
    // 再存一則：原本的每一行都還在，不動它
    f.appendArchive(msg("4"));
    assert.deepEqual(readFileSync(at("archive.jsonl"), "utf8").split("\n").slice(0, 6), rows);
    assert.equal(f.searchArchive(f.latest(f.readArchive()), SECRET).total, 3);
    // 憑證是別把鑰匙加密的：要報錯，不能當成沒登入過，也不能蓋掉
    writeFileSync(at("storage.json"), other.seal("storage", "{}"));
    const before = snapshot();
    const storage = new f.SafeFileStorage(at("storage.json"));
    await assert.rejects(async () => storage.get("refreshToken"), locked("locked"));
    await assert.rejects(async () => storage.set("x", "y"), locked("locked"));
    assert.deepEqual(snapshot(), before);
  } else if (scenario === "imports" || scenario === "importslocked") {
    const people = { me: { mid: "ume", displayName: "我" }, chatList: async () => [], squareChats: () => [], members: async () => [], nameOf: async () => "小明" } as any;
    const U = "u" + "1".repeat(32), G = "c" + "2".repeat(32);
    const txt = (name: string, text: string) => {
      const f = join(tmpdir(), `enil-${process.pid}-${name}.txt`);
      writeFileSync(f, `[LINE] ${name}的聊天記錄\n\n2026/05/01（五）\n09:00\t${SECRET}\t${text}\n09:01\t${SECRET}\t${text}二\n`);
      return f;
    };
    const f = await files();
    const I = await import("./imports.js");
    const path = txt("搜得到就是外洩群", SECRET);
    try {
      const calls = [
        () => I.previewImport(people, { path, chat: U }), () => I.runImport(people, { path, chat: U, me: "" }), () => I.moveImport("x", true), () => I.moveImport("x", false),
        () => I.deleteImport("x"), () => I.editImport(people, { import: "x" }), async () => I.listImports(), async () => I.importedChats(),
        async () => [...I.withImports([])], async () => I.importedView(U), async () => I.missingImports(), () => f.writeBatch("x", ["{}"]),
        () => I.restoreBackup("ume", { path }), async () => I.backupContent(), async () => I.exportMessages(),
      ];
      const before = snapshot();
      for (const call of calls) await assert.rejects(call, locked("locked"));
      assert.deepEqual(snapshot(), before);
      if (scenario === "importslocked") {
        ring.clear(); // 一直拿不到：說出原因，不是空的
        assert.equal((await f.openVault())?.code, "missing");
        for (const call of calls) await assert.rejects(call, locked("missing"));
        assert.deepEqual(snapshot(), before);
      } else {
        assert.equal(await f.openVault(), undefined);
        const one = await I.runImport(people, { path, chat: U, me: "" });
        const two = await I.runImport(people, { path, chat: G, me: "", again: true });
        const texts = (chat?: string) => [...I.withImports(f.readArchive(), chat)].map((m) => m.text);
        assert.equal(texts().length, 4);
        await I.moveImport(two.id, true);
        await I.editImport(people, { import: one.id, separate: true });
        assert.equal(I.importedChats()[0].name, "搜得到就是外洩群");
        await I.editImport(people, { import: one.id, chat: U });
        // 從備份還原的也照加密的規則存
        const bk = join(tmpdir(), `enil-${process.pid}.enilbackup`);
        writeFileSync(bk, await (await import("./export.js")).makeBackup({ account: "ume", chat: null, created: 1 }, { archive: [JSON.stringify(msg("77"))], batches: [] }));
        const restored = (await I.restoreBackup("ume", { path: bk })).archive.id!;
        rmSync(bk);
        assert.equal(texts().length, 3); // 撤回的那批不算
        for (const name of readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && e.name !== "vault.json")) {
          const body = readFileSync(join(name.parentPath, name.name), "utf8");
          assert(!body.includes(SECRET) && body.split("\n").slice(0, -1).every((l) => l.startsWith("enil1.")), name.name); // 每一行都能單獨轉
        }
        await I.moveImport(restored, true); // 下面的則數不含它
        await I.deleteImport(restored);
        await I.moveImport(two.id, false);
        const { scanSealed } = await import("./vault-backup.js");
        assert.deepEqual([...scanSealed().kids], [mine.kid]);

        // 其中一批是別把鑰匙加密的，或混著沒加密的：只影響那一批
        const other = vaultOf(newKey());
        const file = at(`imports/${two.id}.jsonl`);
        const plain = readFileSync(file, "utf8").split("\n").slice(0, -1).map((l) => mine.open("import", l));
        const again = async (rows: string[]) => {
          writeFileSync(file, rows.join("\n") + "\n");
          const J = await import(`./imports.js?${rows[1].length}-${Math.random()}` as string) as typeof I;
          return { texts: [...J.withImports(f.readArchive())].length, missing: J.missingImports(), chat: J.missingImports(U), list: J.listImports() };
        };
        assert.equal((await again([mine.seal("import", plain[0]), plain[1], mine.seal("import", plain[2])])).texts, 4);
        const row = await again([mine.seal("import", plain[0]), mine.seal("import", plain[1]), other.seal("import", plain[2])]);
        assert.deepEqual([row.texts, row.missing.length, row.chat.length], [2, 1, 0]);
        assert.match(row.missing[0].error, /另一把鑰匙/);
        const head = await again(plain.map((l) => other.seal("import", l)));
        assert.deepEqual([head.texts, head.missing.map((m) => m.import), head.list.length], [2, [two.id], 2]);
      }
    } finally { rmSync(path, { force: true }); }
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
  } else if (scenario === "unsure") {
    // 用同名目錄模擬讀不了。沒有 vault.json：只有讀不了的那個不寫，其他照常
    mkdirSync(at("catchup.json"));
    const f = await files();
    assert.equal(await f.openVault(), undefined);
    assert.equal(f.vaultState().status, "off");
    f.appendArchive(msg("1"));
    assert.equal(readFileSync(at("archive.jsonl"), "utf8"), JSON.stringify(msg("1")) + "\n");
    assert.throws(() => f.seal("catchup", "{}"), locked("locked"));
    rmSync(at("catchup.json"), { recursive: true });
    assert.equal(f.seal("catchup", "{}"), "{}", "讀得到、沒加密，就照常寫");
    // 存檔先讀不了，後來發現是加密過的：不接明文上去
    rmSync(at("archive.jsonl"));
    mkdirSync(at("archive.jsonl"));
    assert.equal(await f.openVault(), undefined);
    rmSync(at("archive.jsonl"), { recursive: true });
    const row = mine.seal("archive", JSON.stringify(msg("1"))) + "\n";
    writeFileSync(at("archive.jsonl"), row);
    assert.throws(() => f.appendArchive(msg("2")), locked("missing"));
    assert.equal(readFileSync(at("archive.jsonl"), "utf8"), row);
    // 一個讀不了，另一個已經找到加密過的：找到的要算數
    mkdirSync(at("storage.json"));
    assert.equal((await f.openVault())?.code, "missing");
    // 有 vault.json（關掉過）：不確定就等
    rmSync(at("archive.jsonl"));
    writeVault({ ...await saveKey("keyring", "test", key), on: false });
    assert.equal((await f.openVault())?.code, "locked");
    // 就算已經找到同一把鑰匙加密的內容、也拿得到鑰匙，還是要等
    writeFileSync(at("archive.jsonl"), row);
    assert.equal((await f.openVault())?.code, "locked");
    assert.throws(() => f.appendArchive(msg("2")), locked("locked"));
    assert.equal(readFileSync(at("archive.jsonl"), "utf8"), row);
    rmSync(at("storage.json"), { recursive: true });
    assert.equal(await f.openVault(), undefined);
    assert.equal(f.vaultState().status, "off");
    assert.equal(f.readArchive().length, 1);
  } else if (scenario === "badcred") {
    // 憑證是別把鑰匙加密的：不管怎麼登入都不能走到 QR。連線換成假的，走到了也碰不到 LINE
    let calls = 0;
    globalThis.fetch = async () => { calls++; throw new Error("不該連線"); };
    writeFileSync(at("storage.json"), vaultOf(newKey()).seal("storage", "{}"));
    const f = await files();
    assert.equal(await f.openVault(), undefined);
    const { login, storage } = await import("./login.js");
    const before = snapshot();
    for (const force of ["", "1"]) {
      process.env.LINE_FORCE_QR = force;
      for (const qrAllowed of [false, true]) {
        await assert.rejects(login({ onQr: () => assert.fail("產生了 QR") }, { qrAllowed }), /storage\.json）打不開.*另一把鑰匙/);
      }
    }
    await assert.rejects(async () => storage.clear(), locked("locked"));
    assert.equal(calls, 0);
    assert.deepEqual(snapshot(), before);
    // 照提示移走再重新啟動（重新載入 login.js）：沒登入過的樣子，按登入會走到 QR
    process.env.LINE_FORCE_QR = "";
    rmSync(at("storage.json"));
    const again: typeof import("./login.js") = await import("./login.js" + "?again");
    await assert.rejects(again.login(), (err: any) => err instanceof again.NeedsQrLogin && !err.reason);
    assert.equal(calls, 0);
    await assert.rejects(again.login({}, { qrAllowed: true }), /不該連線/);
    assert(calls > 0);
  } else if (scenario === "badvip") {
    const f = await files();
    assert.equal(await f.openVault(), undefined);
    assert.deepEqual(f.loadVip(), [], "沒有檔案就是沒有");
    mkdirSync(at("state.enc"));
    assert.equal(f.loadVip(), undefined, "讀不到不能當成沒有");
    rmSync(at("state.enc"), { recursive: true });
    // 解不開的：原檔改名留著
    const foreign = vaultOf(newKey()).seal("state", "[]");
    writeFileSync(at("state.enc"), foreign);
    assert.deepEqual(f.loadVip(), []);
    f.saveVip(state().vip);
    assert.deepEqual(f.loadVip(), state().vip);
    const kept = readdirSync(dir).filter((n) => n.startsWith("state.enc.bad-"));
    assert.deepEqual(kept.map((n) => readFileSync(at(n), "utf8")), [foreign]);
  } else if (scenario === "stale") {
    // 載入之後、占到位置之前，別的指令開啟了加密：要用最新的設定與憑證
    writeFileSync(at("storage.json"), '{"refreshToken":"舊的"}');
    const f = await files();
    const storage = new f.SafeFileStorage(at("storage.json"));
    writeVault({ ...await saveKey("keyring", "test", key), on: true });
    writeFileSync(at("storage.json"), mine.seal("storage", '{"refreshToken":"新的"}'));
    const opening = f.openVault();
    assert.equal(f.vaultState().status, "locked", "還在等鑰匙時不能當成沒開加密");
    assert.equal(await opening, undefined);
    assert.equal(await storage.get("refreshToken"), "新的");
    const gone = new f.SafeFileStorage(at("storage.json"));
    rmSync(at("storage.json")); // 用之前被移走：不能留著舊的
    assert.equal(await gone.get("refreshToken"), undefined);
  } else if (scenario === "cli") {
    // daemon 沒開、又沒有鑰匙：不能印出空的
    writeFileSync(at("archive.jsonl"), mine.seal("archive", JSON.stringify(msg("1"))) + "\n");
    for (const args of [["archive"], ["search", "外洩"]]) {
      const r = spawnSync(process.execPath, ["--import", "tsx", "cli.ts", ...args], { encoding: "utf8", cwd: import.meta.dirname });
      assert.equal(r.status, 1);
      assert.match(r.stdout + r.stderr, /存檔讀不了：/);
    }
    const r = spawnSync(process.execPath, ["--import", "tsx", "vault-cli.ts", "unlock"], { encoding: "utf8", cwd: import.meta.dirname });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /終端機/);
  }
}
