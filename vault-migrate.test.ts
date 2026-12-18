// 開啟、關閉加密與轉換既有檔案的自我檢查：npx tsx vault-migrate.test.ts
//
// 只用假的鑰匙與假資料，全部在暫存資料夾。系統保管處是假的（旁邊的 ring.json），不碰真的那個。
// 同一個檔有兩種身分：測試本身，與被它啟動的子程序（--import 時換掉保管處；帶 ENIL_TEST_KILL_AT 就在第幾次改檔案時強制結束）。
import fs from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import assert from "node:assert";
import { execFileSync, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

const { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } = fs;
const PASS = "開機用的 假密碼 甲乙丙丁";

if (process.env.ENIL_TEST_RING) {
  const FAKE = "data:text/javascript," + encodeURIComponent(`import { readFileSync, renameSync, writeFileSync } from "node:fs";
    const file = process.env.ENIL_TEST_RING;
    // 真的保管處不會寫到一半，強制結束時不能留下半個檔
    const put = (r) => { writeFileSync(file + ".tmp", JSON.stringify(r)); renameSync(file + ".tmp", file); };
    const ring = () => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return {}; } };
    export class AsyncEntry {
      constructor(service, id) { this.id = id; }
      async getPassword() { return ring()[this.id] ?? null; }
      async setPassword(v) { put({ ...ring(), [this.id]: v }); }
      async deletePassword() { const r = ring(); delete r[this.id]; put(r); return true; }
    }`);
  registerHooks({ resolve: (name, ctx, next) => name === "@napi-rs/keyring" ? { url: FAKE, shortCircuit: true, format: "module" } : next(name, ctx) });
  if (process.env.ENIL_TEST_TTY) process.stdin.isTTY = true;
  const { ENIL_TEST_KILL_AT: killAt, ENIL_TEST_FAIL: fail } = process.env;
  let n = 0;
  for (const name of ["writeFileSync", "renameSync", "rmSync", "unlinkSync", "readFileSync"] as const) {
    const real = fs[name] as (...a: any[]) => void;
    (fs as any)[name] = (...args: any[]) => {
      // 兩個程式都看到舊的 socket 時，拖慢刪除，讓它們真的撞在一起
      if (process.env.ENIL_TEST_SLOW && String(args[0]).endsWith("/sock")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
      if (killAt && name !== "readFileSync" && ++n === Number(killAt)) {
        if (name === "writeFileSync") real(args[0], Buffer.from(args[1], args[2]?.encoding).subarray(0, 40), { ...args[2], encoding: undefined }); // 寫到一半
        process.kill(process.pid, "SIGKILL");
      }
      // fail：「函式 檔名」，那個檔的那一步丟錯
      if (fail && name === fail.split(" ")[0] && [args[0], name === "renameSync" ? args[1] : undefined].some((a) => a !== undefined && basename(String(a)) === fail.split(" ")[1])) throw Object.assign(new Error("假的硬碟滿"), { code: "ENOSPC" });
      return real(...args);
    };
  }
  syncBuiltinESMExports();
}

const op = process.argv[1] === import.meta.filename ? process.argv[2] : "";
if (op) {
  const m = await import("./vault-migrate.js");
  const { readVault } = await import("./vault-store.js");
  const { openVault } = await import("./vault.js");
  const { createVault, dropPlain, finishMigration, turnOff, turnOn } = m;
  const { backupState, exportKey } = await import("./vault-backup.js");
  const { loadKey } = await import("./vault-store.js");
  const pass = process.env.ENIL_TEST_STORE ? PASS : undefined;
  const start = performance.now();
  let out: unknown;
  if (op === "on") {
    if (!readVault()) await createVault((process.env.ENIL_TEST_STORE ?? "keyring") as any, { passphrase: pass, acceptSameDisk: true });
    out = await turnOn(pass);
  } else if (op === "off") out = await turnOff(pass);
  else if (op === "delete") (await import("./archive.js")).deleteBatch(process.argv[3]);
  else if (op === "rotate" && !readVault()!.old && readVault()!.drop?.some((d: any) => d.from === "rotate")) out = await m.dropPending(); // 跟指令一樣：上次換好了，只差刪舊的
  else if (op === "blocked") out = await m.resetBlocked();
  else if (op === "late-confirm") { // 確認時剛好過了期限、清理的計時器還沒輪到
    const v = await import("./vault.js");
    const failed = await openVault({ passphrase: pass, remember: false });
    if (failed) throw failed;
    const { confirm } = await v.exportForDownload(PASS);
    for (const end = Date.now() + 150; Date.now() < end;) { /* 卡住事件迴圈 */ }
    out = await v.confirmExport(confirm).then(() => "記了", (err: Error) => err.message);
  }
  else if (op === "append") { // daemon 收到新訊息時的寫法
    const failed = await openVault({ passphrase: pass, remember: false }); // daemon 啟動時一定先做
    if (failed) throw failed;
    out = (await import("./archive.js")).appendArchive(JSON.parse(process.argv[3]));
  }
  else if (op === "remember") out = await openVault({ passphrase: PASS, remember: true });
  else if (op === "dump") { // 用 enil 自己的讀法把每個檔解開：開機密碼保管的鑰匙只在 vault.json 裡，測試這邊拿不到
    const failed = await openVault({ passphrase: pass, remember: false });
    if (failed) throw failed;
    const { openText } = await import("./vault.js");
    const dir = process.env.ENIL_STATE_DIR!;
    out = ([["archive", "archive.jsonl"], ["storage", "storage.json"], ["catchup", "catchup.json"], ["import", join("imports", "a.jsonl")], ["import", join("imports", "removed", "b.jsonl")], ["state", "state.enc"]] as const)
      .map(([p, f]) => readFileSync(join(dir, f), "utf8").split("\n").map((row) => { try { return openText(p, row); } catch { return row; } }));
  }
  else if (op === "rotate") {
    await m.beginRotate(pass);
    out = await m.rotateFiles(pass);
    if (!(out as any[]).some((r) => r.error)) {
      const c = readVault()!;
      if (backupState(c) !== "ok") await exportKey(`${process.env.ENIL_STATE_DIR}-${process.hrtime.bigint()}.enilkey`, PASS, c, await loadKey(c, { passphrase: pass }));
      out = [...(out as any[]), ...await m.finishRotate()];
    }
  } else if (op === "move") {
    if (readVault()!.store !== "passphrase") await m.moveKey("passphrase", { passphrase: pass, newPassphrase: PASS });
    out = await m.dropPending();
  }
  else {
    const failed = await openVault({ passphrase: pass, remember: false });
    if (failed) throw failed;
    out = op === "clean" ? dropPlain() : await finishMigration();
  }
  console.log("結果 " + JSON.stringify({ ms: performance.now() - start, out }));
} else if (process.argv[1] === import.meta.filename) {
  await test();
}

async function test() {
  const { isBuiltin } = await import("node:module");
  assert(isBuiltin("node:sqlite"), "要 Node 22.13 以上");
  const { newKey, keyId, vaultOf } = await import("./vault-format.js");
  const { bootId } = await import("./vault-migrate.js");
  const root = mkdtempSync(join(tmpdir(), "enil-migrate-"));
  const key = newKey();
  const mine = vaultOf(key);
  const other = vaultOf(newKey());
  const msg = (id: number, text = `假訊息 ${id}`) => JSON.stringify({ id: String(id), chat: "c1", from: "u1", fromName: "人", text, time: id, contentType: "NONE" });
  const HEAD = JSON.stringify({ id: "a", chat: "c1", file: "假的.txt", total: 2 });
  const VIP = [{ id: "9", chat: "c1", name: "假名字", from: "假名字", text: "還沒讀的假提醒", time: 9 }];
  let count = 0;

  type Box = ReturnType<typeof box>;
  /** 一個狀態資料夾。keyed：已經有鑰匙（關著），存檔混著各種行；否則是還沒開過的明文。 */
  function box(keyed = false, foreign = keyed) {
    const dir = join(root, String(++count));
    const at = (f: string) => join(dir, f);
    mkdirSync(at(join("imports", "removed")), { recursive: true });
    const plain = [msg(1), msg(2, "第二則\n有換行"), msg(3)];
    const torn = Buffer.from('{"id":"4","text":"寫到一半').subarray(0, -1); // 最後一個字也斷掉
    writeFileSync(at("archive.jsonl"), keyed
      ? Buffer.concat([Buffer.from([plain[0], mine.seal("archive", msg(5)), ...(foreign ? [other.seal("archive", msg(6)), "enil2.abc.xyz"] : []), "", plain[1], ...(foreign ? [mine.seal("archive", msg(7)).slice(0, 40)] : []), plain[2]].join("\n") + "\n"), torn])
      : plain.join("\n") + "\n");
    writeFileSync(at("storage.json"), JSON.stringify({ refreshToken: "假憑證" }));
    writeFileSync(at("catchup.json"), JSON.stringify({ gaps: [], missing: [], checked: {} }));
    writeFileSync(at(join("imports", "a.jsonl")), [HEAD, msg(11), msg(12)].join("\n") + "\n");
    writeFileSync(at(join("imports", "removed", "b.jsonl")), [HEAD, msg(13)].join("\n") + "\n");
    writeFileSync(at("state.json"), JSON.stringify({ me: null, updatedAt: 1, chats: [{ name: "假名字" }], vip: VIP }));
    if (keyed) {
      writeFileSync(at("vault.json"), JSON.stringify({ v: 1, id: "t", kid: keyId(key), store: "keyring", on: false }));
      writeFileSync(`${dir}.ring`, JSON.stringify({ t: key.toString("base64") }));
    }
    return { dir, at };
  }
  const FILES = ["archive.jsonl", "storage.json", "catchup.json", join("imports", "a.jsonl"), join("imports", "removed", "b.jsonl")];
  const cfg = (b: Box) => existsSync(b.at("vault.json")) ? JSON.parse(readFileSync(b.at("vault.json"), "utf8")) : undefined;
  const ringKey = (b: Box) => Buffer.from(JSON.parse(readFileSync(`${b.dir}.ring`, "utf8"))[cfg(b).id], "base64");
  /** 資料夾裡的每個檔。鎖（含被強制結束時 SQLite 留下的附檔）不算。 */
  const all = (b: Box) => readdirSync(b.dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && !LOCKS.test(e.name)).map((e) => join(e.parentPath, e.name)).sort();
  const snapshot = (b: Box) => Object.fromEntries(all(b).map((f) => [f, readFileSync(f, "base64")]));
  /** 每個檔解開後的每一行，解不開的照原樣。轉換前後、中斷時都要一模一樣。 */
  function view(b: Box) {
    // 保管處裡的每一把都試：換鑰匙做到一半時兩把都在
    const ring = existsSync(`${b.dir}.ring`) ? Object.values(JSON.parse(readFileSync(`${b.dir}.ring`, "utf8"))) as string[] : [];
    const vaults = cfg(b) ? [mine, ...ring.map((k) => vaultOf(Buffer.from(k, "base64")))] : [];
    const open = (purpose: any, text: string, latin1 = true) => {
      for (const v of vaults) try { return latin1 ? Buffer.from(v.open(purpose, text)).toString("latin1") : v.open(purpose, text); } catch { /* 下一把 */ }
      return text;
    };
    const purposes = ["archive", "storage", "catchup", "import", "import"];
    const files = FILES.map((f, i) => {
      const raw = readFileSync(b.at(f), "latin1");
      return purposes[i] === "archive" || purposes[i] === "import" ? raw.split("\n").map((r) => open(purposes[i], r)) : [open(purposes[i], raw)];
    });
    const vip = cfg(b)?.on ? JSON.parse(open("state", readFileSync(b.at("state.enc"), "utf8"), false)) : JSON.parse(readFileSync(b.at("state.json"), "utf8")).vip;
    return { files, vip };
  }
  const sealedRows = (b: Box, f: string) => readFileSync(b.at(f), "latin1").split("\n").filter((r) => r.startsWith("enil")).length;
  /** 資料夾裡含有這段文字的檔案，不算明文備份。 */
  const leaks = (b: Box, text: string) => all(b).filter((f) => !f.includes("plain-backup") && readFileSync(f).includes(text)).map((f) => basename(f));

  const env = (b: Box, extra: object = {}) => ({ ...process.env, ENIL_STATE_DIR: b.dir, ENIL_TEST_RING: `${b.dir}.ring`, NODE_NO_WARNINGS: "1", ...extra });
  function run(b: Box, what: string, extra: object = {}, args: string[] = []) {
    return new Promise<{ killed: boolean; code: number | null; text: string; ms: number; out: any }>((done) => {
      const p = spawn(process.execPath, ["--import", "tsx", import.meta.filename, what, ...args], { cwd: import.meta.dirname, env: env(b, extra) });
      let text = "";
      for (const s of [p.stdout, p.stderr]) s.setEncoding("utf8").on("data", (d) => { text += d; });
      p.on("close", (code, signal) => {
        const result = /^結果 (.*)$/m.exec(text);
        done({ killed: !result, code: signal ? null : code, text, ...(result ? JSON.parse(result[1]) : { ms: 0, out: undefined }) });
      });
    });
  }
  const ok = async (b: Box, what: string, extra?: object) => { const r = await run(b, what, extra); assert.equal(r.code, 0, r.text); return r; };

  /** 用真的指令跑，假裝有終端機。看到提示才回答，順序要一樣。回答可以是函式：看到提示時才執行（例如在等輸入時改檔）。 */
  function cli(b: Box, args: string[], answers: [RegExp, string | (() => string)][] = [], extra: object = {}) {
    return new Promise<{ code: number | null; text: string }>((done) => {
      const p = spawn(process.execPath, ["--import", "tsx", "--import", "./vault-migrate.test.ts", "vault-cli.ts", ...args], { cwd: import.meta.dirname, env: env(b, { ENIL_TEST_TTY: "1", ...extra }) });
      let text = "", seen = 0;
      const left = [...answers];
      const timer = setTimeout(() => { text += "\n（等太久）"; p.kill(); }, 60_000);
      const next = () => {
        const hit = left.length ? left[0][0].exec(text.slice(seen)) : null;
        if (!hit) return;
        seen += hit.index + hit[0].length;
        const a = left.shift()![1];
        p.stdin.write((typeof a === "function" ? a() : a) + "\n");
        if (!left.length) p.stdin.end();
      };
      if (!left.length) p.stdin.end();
      for (const s of [p.stdout, p.stderr]) s.setEncoding("utf8").on("data", (d) => { text += d; next(); });
      p.on("close", (code) => { clearTimeout(timer); done({ code, text: left.length ? `${text}\n沒問到：${left[0][0]}` : text }); });
    });
  }
  const failed: string[] = [];
  async function check(name: string, body: () => Promise<void>) {
    try { await body(); console.log("過　", name); } catch (err) { failed.push(name); console.log("沒過", name, "\n", (err as Error).stack?.slice(0, 2500)); }
  }

  /** 從第一次改檔案開始，第 1、2、3……步各強制結束一次，直到有一次沒被中斷。attempt 回傳有沒有被中斷，after 檢查並重跑。 */
  async function eachStep(make: () => Box, attempt: (b: Box, at: number) => Promise<boolean>, after: (b: Box, killed: boolean, at: number) => Promise<void>, min = 3) {
    let at = 0;
    for (let killed = true; killed;) {
      const b = make();
      killed = await attempt(b, ++at);
      await after(b, killed, at);
      rmSync(b.dir, { recursive: true, force: true });
    }
    assert(at > min, `只測到 ${at} 步`);
  }
  /** between：中斷後、重跑前先做的事（例如試別的指令）。 */
  async function killEverywhere(make: () => Box, what: string, done: (b: Box) => void, between?: (b: Box) => Promise<void>) {
    // 例外：vault.json 的暫存檔名是隨機的，會留著；裡面沒有明文
    let steps = 0, finished = false;
    const worker = async () => {
      while (!finished) {
        const at = ++steps;
        const b = make();
        const before = view(b);
        const r = await run(b, what, { ENIL_TEST_KILL_AT: String(at) });
        if (!r.killed) { finished = true; assert.equal(r.code, 0, r.text); steps = Math.min(steps, at); }
        else assert.equal(r.code ?? 1, 1, r.text);
        assert.deepEqual(view(b), before, `第 ${at} 步中斷後內容不一樣`);
        // 開到一半的，重跑指令或讓 daemon 啟動都要能接著做完；換鑰匙到一半時 daemon 要兩把都讀得到
        if (what === "rotate" && at % 2) await ok(b, "finish");
        if (r.killed && between) await between(b);
        // 換鑰匙做完後再跑一次就是再換一把，所以只在中斷時重跑
        if (r.killed || what !== "rotate") await ok(b, what === "on" && at % 2 && cfg(b)?.on ? "finish" : what);
        assert.deepEqual(view(b), before, `第 ${at} 步中斷、重跑後內容不一樣`);
        assert.deepEqual(all(b).filter((f) => f.endsWith(".tmp") && !basename(f).startsWith("vault.json.")), [], `第 ${at} 步之後留下暫存檔`);
        done(b);
        rmSync(b.dir, { recursive: true, force: true });
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));
    assert(steps > 15, `只測到 ${steps} 步`);
    console.log(`　　　${what}：${steps} 步`);
  }
  const isOn = (b: Box) => {
    assert.equal(cfg(b).on, true);
    for (const f of FILES.slice(1)) assert(!readFileSync(b.at(f), "utf8").includes("{"), `${f} 還有明文`);
    assert.deepEqual(readFileSync(b.at("archive.jsonl"), "latin1").split("\n").filter((r) => r && !r.startsWith("enil") && r.includes("}")), []);
  };
  /** 開好的資料夾，關閉的測試從這裡開始。 */
  async function opened(keyed = false) { const b = box(keyed, false); await ok(b, "on"); return b; }
  const LOCKS = /^(vault\.lock(-journal|-wal|-shm)?|sock\.lock)$/;
  const copy = (from: Box) => {
    const dir = join(root, String(++count));
    fs.cpSync(from.dir, dir, { recursive: true });
    fs.copyFileSync(`${from.dir}.ring`, `${dir}.ring`);
    return { dir, at: (f: string) => join(dir, f) };
  };

  try {
    await check("全新安裝：沒有東西要轉也開得起來；建鑰匙失敗等於沒開過", async () => {
      const b = box();
      for (const f of readdirSync(b.dir)) rmSync(b.at(f), { recursive: true });
      const r = await ok(b, "on");
      assert.deepEqual([cfg(b).on, r.out.filter((x: any) => x.changed || x.error)], [true, []]);
      // 建鑰匙失敗：等於沒開過
      const c = box();
      const before = snapshot(c);
      writeFileSync(`${c.dir}.ring`, "{}");
      assert((await run(c, "on", { ENIL_TEST_FAIL: `writeFileSync ${basename(c.dir)}.ring.tmp` })).killed);
      assert.deepEqual(snapshot(c), before);
    });

    await check("有加密過的資料卻沒有設定檔：不換一把新鑰匙", async () => {
      const b = box(true);
      rmSync(b.at("vault.json"));
      const before = snapshot(b);
      const r = await run(b, "on");
      assert.match(r.text, /import-key/);
      assert.deepEqual(snapshot(b), before);
    });

    await check("明文存檔第一次開啟，再關掉：每個位元組都跟原本一樣", async () => {
      const b = box();
      const before = snapshot(b);
      const content = view(b);
      const r = await ok(b, "on");
      assert.deepEqual(r.out.map((x: any) => x.error).filter(Boolean), []);
      isOn(b);
      assert.deepEqual(view(b), content);
      for (const text of ["假訊息", "假憑證", "假名字", "還沒讀的假提醒"]) assert.deepEqual(leaks(b, text), []);
      assert.equal(readFileSync(b.at("archive.jsonl.plain-backup"), "base64"), before[b.at("archive.jsonl")]);
      if (process.platform !== "win32") assert.equal(fs.statSync(b.at("archive.jsonl.plain-backup")).mode & 0o777, 0o600);
      await ok(b, "off");
      for (const f of FILES) assert.equal(readFileSync(b.at(f), "base64"), before[b.at(f)], f);
      assert.deepEqual(JSON.parse(readFileSync(b.at("state.json"), "utf8")).vip, VIP);
      assert.deepEqual([cfg(b).on, existsSync(b.at("state.enc")), existsSync(`${b.dir}.ring`)], [false, false, true]);
      // 再開：沿用同一把，同樣內容的明文備份不再多留一份
      const { kid } = cfg(b);
      await ok(b, "on");
      assert.equal(cfg(b).kid, kid);
      assert.equal(readdirSync(b.dir).filter((f) => f.includes("plain-backup")).length, 1);
    });

    await check("明文、加密、半行、別把鑰匙、未來版本混在一起：行數與內容不變", async () => {
      const b = box(true);
      const before = view(b);
      const rows = readFileSync(b.at("archive.jsonl"), "latin1").split("\n");
      const r = await ok(b, "on");
      assert.deepEqual([r.out[0].changed, r.out[0].kept], [3, 4]); // 別把鑰匙、未來版本、斷掉的密文、斷掉的明文
      const after = readFileSync(b.at("archive.jsonl"), "latin1").split("\n");
      assert.equal(after.length, rows.length);
      for (const i of [1, 2, 3, 4, 6, 8]) assert.equal(after[i], rows[i]); // 不用轉、看不懂的，一個位元組都不動
      assert.deepEqual(view(b), before);
      // 有解不開的密文：不能說關好了，也不動任何檔案
      const on = snapshot(b);
      const off = await cli(b, ["disable"], [[/輸入 disable 繼續/, "disable"]]);
      assert.equal(off.code, 1);
      assert.match(off.text, /archive\.jsonl：有 3 行解不開（第 3、4、7 行）/);
      assert.match(off.text, /移到別的資料夾/);
      assert.match(off.text, /放進另一個[\s\S]*import-key/, "要先放進要救的資料，import-key 才核對得了");
      assert.doesNotMatch(off.text, /舊版也讀得到/);
      assert.deepEqual(snapshot(b), on);
      // 照說明把那幾行移走就關得掉
      writeFileSync(b.at("archive.jsonl"), after.filter((_, i) => ![2, 3, 6].includes(i)).join("\n"), "latin1");
      await ok(b, "off");
      assert.equal(cfg(b).on, false);
      assert.equal(sealedRows(b, "archive.jsonl"), 0);
    });

    await check("開啟時，每一步都強制結束一次", () => killEverywhere(() => box(true), "on", isOn));
    const ready = await opened(true);
    await check("關閉時，每一步都強制結束一次", () => killEverywhere(() => copy(ready), "off", (b) => {
      assert.equal(cfg(b).on, false);
      assert.equal(sealedRows(b, "archive.jsonl"), 0);
    }));

    /** 還要靠這把鑰匙才解得開的行數，含提醒。 */
    const needs = (b: Box, kid: string) => {
      const v = [mine, ...(existsSync(`${b.dir}.ring`) ? Object.values(JSON.parse(readFileSync(`${b.dir}.ring`, "utf8"))) as string[] : []).map((k) => vaultOf(Buffer.from(k, "base64")))].find((x) => x.kid === kid)!;
      const purposes: Record<string, any> = { "archive.jsonl": "archive", "storage.json": "storage", "catchup.json": "catchup", "state.enc": "state" };
      return all(b).flatMap((f) => {
        const purpose = purposes[basename(f)] ?? (f.endsWith(".jsonl") && f.includes("imports") ? "import" : undefined);
        if (!purpose) return [];
        return readFileSync(f, "latin1").split("\n").filter((r) => r.startsWith(`enil1.${kid}.`) && (() => { try { v.open(purpose, r); return true; } catch { return false; } })());
      }).length;
    };
    await check("換鑰匙時，每一步都強制結束一次：兩把都讀得到，做完沒有一行要靠舊鑰匙", () => killEverywhere(() => copy(ready), "rotate", (b) => {
      const c = cfg(b);
      assert.equal(c.old, undefined);
      assert.notEqual(c.kid, keyId(key));
      assert.deepEqual([c.retired, c.backup.kid, c.drop], [[keyId(key)], c.kid, undefined]);
      assert.equal(needs(b, keyId(key)), 0);
      assert(sealedRows(b, "archive.jsonl") > 0 && needs(b, c.kid) > 0);
      assert.equal(JSON.parse(readFileSync(`${b.dir}.ring`, "utf8")).t, undefined, "舊鑰匙要刪掉");
    }));

    await check("換鑰匙：沒換完、沒重新備份都不刪舊鑰匙；備份過期；舊備份開得了舊副本、開不了新的", async () => {
      const b = await opened(true); // 匯入時資料只能有一把鑰匙
      const oldFile = join(root, `舊的-${count}.enilkey`), newFile = join(root, `新的-${count}.enilkey`);
      assert.equal((await cli(b, ["export-key", oldFile], [[/新密碼/, PASS], [/再輸入一次/, PASS]])).code, 0);
      const copyBefore = copy(b); // 換之前留下的檔案副本
      const content = view(b);
      assert.equal((await cli(b, ["rotate"], [[/輸入 rotate 繼續/, "n"]])).code, 1);
      assert.equal(cfg(b).old, undefined);
      const half = await cli(b, ["rotate"], [[/輸入 rotate 繼續/, "rotate"]], { ENIL_TEST_FAIL: "writeFileSync catchup.json.tmp" });
      assert.equal(half.code, 1, half.text);
      assert.match(half.text, /兩把鑰匙都留著/);
      assert.equal(cfg(b).old.kid, keyId(key));
      assert.deepEqual(view(b), content);
      const mid = await cli(b, ["status"]);
      assert.match(mid.text, /rotate）還沒做完/);
      assert.match(mid.text, /過期了/);
      const skip = await cli(b, ["rotate"], [[/略過請輸入 skip/, "skip"]]);
      assert.equal(skip.code, 1, skip.text);
      assert.match(skip.text, /舊鑰匙先留著/);
      assert.equal(needs(b, keyId(key)), 0);
      assert(cfg(b).old && JSON.parse(readFileSync(`${b.dir}.ring`, "utf8")).t, "沒重新備份前舊鑰匙要留著");
      assert.match((await cli(b, ["status"])).text, /過期了/);
      const done = await cli(b, ["rotate"], [[/略過請輸入 skip/, newFile], [/新密碼/, PASS], [/再輸入一次/, PASS]]);
      assert.equal(done.code, 0, done.text);
      assert.equal(cfg(b).old, undefined);
      assert.deepEqual(view(b), content);
      assert.match((await cli(b, ["status"])).text, /金鑰備份：有/);
      // 舊備份拿去開新的：說明原因，不改檔案
      const now = snapshot(b);
      const wrong = await cli(b, ["import-key", oldFile, "--store", "keyring"], [[/備份檔的密碼/, PASS]]);
      assert.equal(wrong.code, 1);
      assert.match(wrong.text, /換鑰匙（rotate）之前的那把.*打得開換鑰匙之前留下的檔案副本，打不開現在的資料/);
      assert.deepEqual(snapshot(b), now);
      // 舊備份開舊副本：放進新的資料夾匯入，內容跟換之前一樣
      rmSync(copyBefore.at("vault.json"));
      writeFileSync(`${copyBefore.dir}.ring`, "{}");
      const back = await cli(copyBefore, ["import-key", oldFile, "--store", "keyring"], [[/備份檔的密碼/, PASS]]);
      assert.equal(back.code, 0, back.text);
      assert.deepEqual(view(copyBefore), content);
      // 新備份開新的
      assert.match((await cli(b, ["import-key", newFile, "--store", "keyring"], [[/備份檔的密碼/, PASS]])).text, /已經拿得到這把鑰匙/);
    });

    const data = (b: Box) => Object.fromEntries(Object.entries(snapshot(b)).filter(([f]) => !/^vault\.(json|lock)/.test(basename(f))).map(([f, d]) => [f.slice(b.dir.length), d])); // 設定與鎖不算
    const STORE = { ENIL_TEST_STORE: "passphrase" };
    const ringHas = (b: Box, id: string) => Boolean(JSON.parse(readFileSync(`${b.dir}.ring`, "utf8"))[id]);

    await check("換保管方式：存檔不重寫；每一步強制結束，舊的照樣能用；做完刪舊的；換回來也行", async () => {
      let last: Box | undefined;
      await eachStep(() => copy(ready), async (b, at) => (await run(b, "move", { ENIL_TEST_KILL_AT: String(at), ...STORE })).killed, async (b, killed, at) => {
        const before = data(ready), content = view(ready);
        assert.deepEqual(data(b), before, `第 ${at} 步`);
        await ok(b, "finish", STORE); // 中斷後 daemon 照樣拿得到
        await ok(b, killed ? "move" : "finish", STORE);
        assert.deepEqual([cfg(b).store, cfg(b).id, cfg(b).drop, ringHas(b, "t")], ["passphrase", "t", undefined, false]);
        assert.deepEqual([data(b), view(b)], [before, content]);
        if (!killed) last = copy(b);
      });
      const b = last!;
      const backTo = await cli(b, ["move", "--store", "keyring"], [[/輸入 move 繼續/, "move"], [/開機密碼：/, PASS]]);
      assert.equal(backTo.code, 0, backTo.text);
      assert.deepEqual([cfg(b).store, cfg(b).wrapped], ["keyring", undefined]);
      assert.deepEqual(data(b), data(ready));
      assert.equal((await cli(b, ["move"])).code, 2);
      assert.match((await cli(b, ["move", "--store", "keyring"])).text, /已經放在 keyring/);
    });

    await check("刪舊鑰匙失敗：先說沒刪掉，不說完成；換鑰匙不會把換保管方式留下的當成自己的；再跑一次只清理並講明", async () => {
      const b = copy(ready);
      const fail = { ENIL_TEST_FAIL: `writeFileSync ${basename(b.dir)}.ring.tmp` };
      const r = await cli(b, ["move", "--store", "passphrase"], [[/輸入 move 繼續/, "move"], [/新密碼/, PASS], [/再輸入一次/, PASS]], fail);
      assert.equal(r.code, 1, r.text);
      assert.match(r.text, /鑰匙已經改放在 passphrase，但保管處裡的舊鑰匙沒刪掉/);
      assert.doesNotMatch(r.text, /原本那份也刪了/);
      assert.deepEqual([cfg(b).store, cfg(b).drop?.[0]?.from, ringHas(b, "t")], ["passphrase", "move", true]);
      assert.match((await cli(b, ["status"])).text, /還有 1 把舊鑰匙沒刪掉/);
      const rotate = await cli(b, ["rotate"], [[/輸入 rotate 繼續/, "n"]]);
      assert.doesNotMatch(rotate.text, /只清理/);
      const clean = await cli(b, ["move", "--store", "passphrase"]);
      assert.equal(clean.code, 0, clean.text);
      assert.match(clean.text, /這次只清理/);
      assert.deepEqual([cfg(b).drop, ringHas(b, "t")], [undefined, false]);
    });

    // 末行沒有換行：只看格式決定是不是殘行。25、80 字是斷掉的；83 字與整行格式完整，要照常核對
    for (const [name, cut, outcome] of [["25 字", 25, "torn"], ["80 字", 80, "torn"], ["83 字", 83, "blocked"], ["完整無換行", undefined, "rotated"]] as const) {
      await check(`換鑰匙時末行沒有換行（${name}）：殘的原樣留著、完整的照常換或擋住；續寫一則後新備份在沒有設定的資料夾匯回解得開`, async () => {
        const b = await opened(true);
        const tail = mine.seal("archive", msg(20)).slice(0, cut);
        const body = readFileSync(b.at("archive.jsonl"), "latin1");
        fs.appendFileSync(b.at("archive.jsonl"), "\n" + tail); // 斷電留下的末行，沒有換行
        const file = join(root, `末行-${count}.enilkey`);
        const answers: [RegExp, string][] = [[/輸入 rotate 繼續/, "rotate"], [/略過請輸入 skip/, file], [/新密碼/, PASS], [/再輸入一次/, PASS]];
        let r = await cli(b, ["rotate"], outcome === "blocked" ? answers.slice(0, 1) : answers);
        if (outcome === "blocked") {
          assert.equal(r.code, 1, r.text);
          assert.match(r.text, /1 行看起來完整，舊鑰匙卻解不開/);
          assert(cfg(b).old && ringHas(b, "t"));
          writeFileSync(b.at("archive.jsonl"), body, "latin1"); // 人照說明把那行移走
          r = await cli(b, ["rotate"], answers.slice(1));
        }
        assert.equal(r.code, 0, r.text);
        assert.equal(cfg(b).old, undefined);
        const after = readFileSync(b.at("archive.jsonl"), "latin1");
        if (outcome === "torn") {
          assert.match(r.text, /archive\.jsonl：換成新鑰匙 \d+ 筆，\d+ 筆沒換、原樣留著/);
          assert(after.endsWith("\n" + tail));
        } else assert(!after.includes(`enil1.${keyId(key)}.`), "還有舊鑰匙的行");
        if (outcome === "rotated") assert(!after.endsWith("\n"), "末行被補了換行");
        // 續寫一則：沒有換行的末行要先補換行，不能黏在一起
        assert.equal((await run(b, "append", {}, [msg(21)])).code, 0);
        const content = view(b);
        assert.equal(content.files[0].filter((x) => x.includes(`"id":"21"`)).length, 1);
        if (outcome === "rotated") assert.equal(content.files[0].filter((x) => x.includes(`"id":"20"`)).length, 1);
        const c = copy(b);
        rmSync(c.at("vault.json"));
        writeFileSync(`${c.dir}.ring`, "{}");
        const back = await cli(c, ["import-key", file, "--store", "keyring"], [[/備份檔的密碼/, PASS]]);
        assert.equal(back.code, 0, back.text);
        assert.deepEqual(view(c), content);
      });
    }

    await check("換鑰匙：截斷的密文和寫到一半的明文都算進原樣留著的筆數", async () => {
      const b = await opened(true);
      writeFileSync(b.at("archive.jsonl"), [mine.seal("archive", msg(50)), mine.seal("archive", msg(51)).slice(0, 32), '{"torn":'].join("\n"));
      const r = await cli(b, ["rotate"], [[/輸入 rotate 繼續/, "rotate"], [/略過請輸入 skip/, "skip"]]);
      assert.match(r.text, /archive\.jsonl：換成新鑰匙 1 筆，2 筆沒換、原樣留著/);
      // 續跑：完整的新鑰匙密文不重算，同編號卻截斷的照樣算進原樣留著
      const fresh = vaultOf(ringKey(b));
      const rows = [fresh.seal("archive", msg(60)), fresh.seal("archive", msg(61)).slice(0, 32)];
      writeFileSync(b.at("archive.jsonl"), rows.join("\n"));
      const again = await cli(b, ["rotate"], [[/略過請輸入 skip/, "skip"]]);
      assert.match(again.text, /archive\.jsonl：換成新鑰匙 0 筆，1 筆沒換、原樣留著/);
      assert.equal(readFileSync(b.at("archive.jsonl"), "latin1"), rows.join("\n"));
    });

    await check("下載的金鑰備份：過了期限才確認，就算清理的計時器還沒跑也不記", async () => {
      const b = await opened(true);
      const before = readFileSync(b.at("vault.json"), "utf8");
      const r = await run(b, "late-confirm", { ENIL_TEST_EXPORT_KEY_MS: "50" });
      assert.match(String(r.out), /過期/, r.text);
      assert.equal(readFileSync(b.at("vault.json"), "utf8"), before);
    });

    await check("沒有設定檔、加密過的行是末行且沒有換行：仍然算加密過，不換新鑰匙、不寫明文", async () => {
      const b = box();
      rmSync(b.at("vault.json"), { force: true });
      writeFileSync(b.at("archive.jsonl"), msg(1) + "\n" + mine.seal("archive", msg(2)));
      const before = snapshot(b);
      assert.match((await run(b, "on")).text, /import-key/);
      const w = await run(b, "append", {}, [msg(3)]);
      assert.notEqual(w.code, 0, w.text);
      assert.match((await cli(b, ["status"])).text, /有加密過的資料/);
      assert.deepEqual(snapshot(b), before);
    });

    await check("看起來完整、舊鑰匙卻解不開的行：說清楚並擋住收尾，舊鑰匙留著", async () => {
      const b = await opened(true);
      const rows = readFileSync(b.at("archive.jsonl"), "latin1").split("\n");
      const i = rows.findIndex((x) => x.startsWith("enil1."));
      rows[i] = rows[i].slice(0, 30) + (rows[i][30] === "A" ? "B" : "A") + rows[i].slice(31); // 改一個字，格式還是完整的
      writeFileSync(b.at("archive.jsonl"), rows.join("\n"), "latin1");
      const r = await cli(b, ["rotate"], [[/輸入 rotate 繼續/, "rotate"]]);
      assert.equal(r.code, 1, r.text);
      assert.match(r.text, /1 行看起來完整，舊鑰匙卻解不開/);
      assert(cfg(b).old && ringHas(b, "t"));
    });

    await check("只少舊鑰匙：沒有資料要靠它就照常做完、不准 reset；還有的話說缺哪把，准 reset；開機密碼要問過才算忘了", async () => {
      const b = await opened(true);
      assert.equal((await cli(b, ["rotate"], [[/輸入 rotate 繼續/, "rotate"], [/略過請輸入 skip/, "skip"]])).code, 1);
      const ring = JSON.parse(readFileSync(`${b.dir}.ring`, "utf8"));
      delete ring.t; // 舊的那把不見了，資料都已經是新的
      writeFileSync(`${b.dir}.ring`, JSON.stringify(ring));
      assert.match((await cli(b, ["reset"])).text, /拿得到，不用 reset/);
      // 暫時讀不了存檔：不知道還有沒有資料靠舊鑰匙，不能當成可以 reset
      const busy = await cli(b, ["reset"], [], { ENIL_TEST_FAIL: "readFileSync archive.jsonl" });
      assert.equal(busy.code, 1, busy.text);
      assert.match(busy.text, /暫時讀不了[\s\S]*不能 reset/);
      const done = await cli(b, ["rotate"], [[/略過請輸入 skip/, join(root, `少舊-${count}.enilkey`)], [/新密碼/, PASS], [/再輸入一次/, PASS]]);
      assert.equal(done.code, 0, done.text);
      assert.equal(cfg(b).old, undefined);

      const m = await opened(true);
      assert.equal((await cli(m, ["rotate"], [[/輸入 rotate 繼續/, "rotate"]], { ENIL_TEST_FAIL: "writeFileSync catchup.json.tmp" })).code, 1);
      const r2 = JSON.parse(readFileSync(`${m.dir}.ring`, "utf8"));
      delete r2.t;
      writeFileSync(`${m.dir}.ring`, JSON.stringify(r2));
      const stuck = await cli(m, ["rotate"]);
      assert.equal(stuck.code, 1);
      assert.match(stuck.text, new RegExp(`還有 1 筆要靠舊鑰匙（${keyId(key)}）`));
      const reset = await cli(m, ["reset"], [[/輸入 reset 繼續/, "n"]]);
      assert.match(reset.text, /已取消/);

      const p = await opened(true);
      await ok(p, "move", STORE);
      assert.match((await cli(p, ["reset"], [[/開機密碼/, PASS]])).text, /拿得到，不用 reset/);
      assert.match((await cli(p, ["reset"], [[/開機密碼/, "打錯的密碼"]])).text, /開機密碼不對/);
      assert.match((await cli(p, ["reset"], [[/開機密碼/, ""], [/輸入 reset 繼續/, "n"]])).text, /已取消/);
    });

    await check("上鎖：不是開機密碼保管、或已經關掉又沒有密文的說沒有用；換鑰匙到一半時新舊兩份記憶體鑰匙都清；不改資料檔", async () => {
      const b = copy(ready);
      const no = await cli(b, ["lock"]);
      assert.equal(no.code, 1);
      assert.match(no.text, /不是用開機密碼/);
      await ok(b, "move", STORE);
      const mem = process.platform === "linux" ? join(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid!()}`, "enil") : "";
      await ok(b, "remember", STORE);
      assert.equal((await cli(b, ["rotate"], [[/輸入 rotate 繼續/, "rotate"], [/開機密碼/, PASS], [/略過請輸入 skip/, "skip"]])).code, 1);
      await ok(b, "remember", STORE);
      const ids = [cfg(b).old.id, cfg(b).id];
      const kept = () => ids.filter((id) => mem && existsSync(join(mem, `${id}-key`)));
      if (mem && existsSync(join(mem, `${ids[1]}-key`))) assert.equal(kept().length, 2); // 有記憶體檔案系統才測得到
      const now = snapshot(b);
      const yes = await cli(b, ["lock"]);
      assert.equal(yes.code, 0, yes.text);
      assert.deepEqual(kept(), []);
      assert.deepEqual(snapshot(b), now);

      const off = await opened(true);
      await ok(off, "move", STORE);
      await ok(off, "off", STORE);
      const r = await cli(off, ["lock"]);
      assert.equal(r.code, 1);
      assert.match(r.text, /加密已經關了/);
    });

    await check("重新開始：拿得到鑰匙不准；要確認；每一步中斷都能重跑；改名保留、不刪東西；日後用備份解得開", async () => {
      const t = await opened(true);
      const bk = join(root, `reset-${count}.enilkey`);
      assert.equal((await cli(t, ["export-key", bk], [[/新密碼/, PASS], [/再輸入一次/, PASS]])).code, 0);
      const before = snapshot(t);
      const content = view(t);
      const can = await cli(t, ["reset"]);
      assert.equal(can.code, 1);
      assert.match(can.text, /拿得到，不用 reset/);
      writeFileSync(`${t.dir}.ring`, "{}"); // 鑰匙不見了
      const lost = snapshot(t);
      const no = await cli(t, ["reset"], [[/輸入 reset 繼續/, "n"]]);
      assert.equal(no.code, 1);
      assert.match(no.text, /import-key[\s\S]*匯出過金鑰備份/);
      assert.deepEqual(snapshot(t), lost);
      const rel = (b: Box, f: string) => f.slice(b.dir.length);
      let last: Box | undefined;
      await eachStep(() => copy(t), async (b, at) => (await cli(b, ["reset"], [[/輸入 reset 繼續/, "reset"]], { ENIL_TEST_KILL_AT: String(at) })).code !== 0, async (b, killed) => { // Windows 上被殺的代碼是 1
        if (killed) assert.equal((await cli(b, ["reset"], [[/輸入 reset 繼續/, "reset"]])).code, 0);
        // 每個檔都還在，只是換了名字
        const renamed = Object.entries(snapshot(b)).map(([g, d]) => [rel(b, g), d]);
        for (const [f, d] of Object.entries(before).map(([g, d]) => [rel(t, g), d])) {
          const hit = renamed.find(([g, e]) => e === d && (g === f || g.startsWith(`${f}.locked-`)));
          assert(hit, `${basename(f)} 不見了`);
          if (/\b(archive\.jsonl|storage\.json|catchup\.json|state\.enc|vault\.json|a\.jsonl|b\.jsonl)$/.test(f)) assert.notEqual(hit[0], f, `${basename(f)} 沒改名`);
        }
        if (!killed) last = copy(b);
      });
      const b = last!;
      assert.match((await cli(b, ["status"])).text, /沒有開/);
      // 日後找到備份：改回原名放進另一個資料夾，匯入就解得開
      const c = copy(b);
      for (const f of all(c)) if (/\.locked-/.test(f) && !basename(f).startsWith("vault.json")) fs.renameSync(f, f.replace(/\.locked-[\d-]+$/, ""));
      for (const f of all(c)) if (basename(f).startsWith("vault.json")) rmSync(f);
      const back = await cli(c, ["import-key", bk, "--store", "keyring"], [[/備份檔的密碼/, PASS]]);
      assert.equal(back.code, 0, back.text);
      assert.deepEqual(view(c), content);
      // 原本的資料夾可以用新鑰匙重新開始
      const fresh = await cli(b, ["enable", "--store", "keyring"], [[/輸入 enable 繼續/, "enable"], [/略過請輸入 skip/, "skip"]]);
      assert.equal(fresh.code, 0, fresh.text);
      assert.notEqual(cfg(b).kid, keyId(key));
    });

    await check("重新開始：還沒轉完的明文憑證與批次也改名，不會被下次自動載入", async () => {
      const b = await opened(true);
      writeFileSync(b.at("storage.json"), JSON.stringify({ refreshToken: "沒轉完的假憑證" }));
      writeFileSync(b.at(join("imports", "c.jsonl")), [HEAD, msg(30)].join("\n") + "\n");
      writeFileSync(`${b.dir}.ring`, "{}");
      const r = await cli(b, ["reset"], [[/輸入 reset 繼續/, "reset"]]);
      assert.equal(r.code, 0, r.text);
      for (const f of ["storage.json", join("imports", "c.jsonl")]) {
        assert(!existsSync(b.at(f)), `${f} 還在原名`);
        assert(readdirSync(dirname(b.at(f))).some((n) => n.startsWith(`${basename(f)}.locked-`)), `${f} 沒有留下`);
      }
    });

    // 確認過的清單先存起來：中斷後重跑只續這次的，不重問；做完清掉，只剩 locked 檔的不再准 reset
    for (const kind of ["只缺舊鑰匙", "沒有設定"] as const) {
      await check(`重新開始（${kind}）：每一步中斷後重跑只續確認過的檔，做完清掉進度；歷史的 locked 檔不放行`, async () => {
        const t = await opened(true);
        if (kind === "只缺舊鑰匙") {
          assert.equal((await cli(t, ["rotate"], [[/輸入 rotate 繼續/, "rotate"]], { ENIL_TEST_FAIL: "writeFileSync catchup.json.tmp" })).code, 1);
          const ring = JSON.parse(readFileSync(`${t.dir}.ring`, "utf8"));
          delete ring.t;
          writeFileSync(`${t.dir}.ring`, JSON.stringify(ring));
        } else {
          rmSync(t.at("vault.json"));
          writeFileSync(`${t.dir}.ring`, "{}");
        }
        // 用原名對內容
        const named = (b: Box) => Object.fromEntries(Object.entries(snapshot(b)).map(([g, d]) => [g.slice(b.dir.length).replace(/\.locked-[\d-]+$/, ""), d]));
        const before = named(t);
        let killedAfterSave = false;
        await eachStep(() => copy(t), async (b, at) => (await cli(b, ["reset"], [[/輸入 reset 繼續/, "reset"]], { ENIL_TEST_KILL_AT: String(at) })).code !== 0, async (b, killed) => {
          if (killed) {
            const pending = existsSync(b.at("reset.json"));
            killedAfterSave ||= pending;
            const again = await cli(b, ["reset"], pending ? [] : [[/輸入 reset 繼續/, "reset"]]);
            assert.equal(again.code, 0, again.text);
            if (pending) assert.match(again.text, /上次確認過的 reset 沒做完/);
          }
          assert(!existsSync(b.at("reset.json")), "進度沒清掉");
          const names = all(b).map((f) => basename(f));
          assert.deepEqual(names.filter((n) => /\.locked-[\d-]+-\d+$/.test(n) && !/\.locked-\d{4}-\d\d-\d\d$/.test(n)), [], "同一個檔改名兩次");
          const now = named(b);
          const diff = [...new Set([...Object.keys(now), ...Object.keys(before)])].filter((k) => now[k] !== before[k]);
          assert.deepEqual(diff, [], `內容不一樣：${diff.map((k) => `${k}（${k in before ? "原本有" : "原本沒有"}、${k in now ? "現在有" : "現在沒有"}）`).join("、")}；現在的檔：${all(b).map((g) => g.slice(b.dir.length)).join("、")}`);
          for (const f of FILES) assert(!existsSync(b.at(f)), `${f} 沒改名`);
          const later = await cli(b, ["reset"]);
          assert.equal(later.code, 1, later.text);
          assert.match(later.text, /沒有加密過的資料，不用 reset/);
        });
        assert(killedAfterSave, "沒有測到存了進度之後的中斷");
      });
    }

    // 存好進度、還沒改第一個檔，或已經改了第一個時中斷，回傳那個資料夾
    async function stopped(make: () => Box, renamed: number) {
      for (let at = 1; at < 40; at++) {
        const b = make();
        await cli(b, ["reset"], [[/輸入 reset 繼續/, "reset"]], { ENIL_TEST_KILL_AT: String(at) });
        if (existsSync(b.at("reset.json")) && all(b).filter((f) => /\.locked-/.test(f)).length === renamed) return b;
        rmSync(b.dir, { recursive: true, force: true });
      }
      throw new Error("找不到那一步");
    }
    const lost = () => { const b = box(true); rmSync(b.at("vault.json")); writeFileSync(`${b.dir}.ring`, "{}"); return b; };

    await check("重新開始的進度：複製到別的資料夾後續跑，要重新確認，原資料夾不動", async () => {
      const a = await stopped(lost, 0);
      const before = snapshot(a);
      const b = copy(a);
      const no = await cli(b, ["reset"], [[/輸入 reset 繼續/, "n"]]);
      assert.equal(no.code, 1, no.text);
      assert.match(no.text, /別的資料夾確認的[\s\S]*已取消/);
      const yes = await cli(b, ["reset"], [[/輸入 reset 繼續/, "reset"]]);
      assert.equal(yes.code, 0, yes.text);
      assert(!yes.text.includes(a.dir), "畫面上出現原資料夾");
      for (const f of FILES) assert(!existsSync(b.at(f)) && existsSync(a.at(f)), f);
      assert(!existsSync(b.at("reset.json")));
      assert.deepEqual(snapshot(a), before);
    });

    await check("重新開始的進度：改好的原名又出現新檔、或還沒改的換了內容，要重新確認，不改新檔", async () => {
      const a = await stopped(lost, 1);
      const done = all(a).find((f) => /\.locked-/.test(f))!;
      const name = basename(done).replace(/\.locked-[\d-]+$/, "");
      writeFileSync(join(dirname(done), name), msg(40) + "\n"); // 服務重新啟動寫回原名
      const before = snapshot(a);
      const r = await cli(a, ["reset"]); // 密文都已經改名，重新確認時就不准了
      assert.equal(r.code, 1, r.text);
      assert.match(r.text, /原名又出現了新的檔[\s\S]*沒有更動任何檔案/);
      assert.deepEqual(snapshot(a), before);

      // 已經改好的新名被換掉（例如從副本還原錯版本）：不能當成保存好了
      const d = await stopped(lost, 1);
      writeFileSync(all(d).find((f) => /\.locked-/.test(f))!, msg(41) + "\n");
      const before3 = snapshot(d);
      const r3 = await cli(d, ["reset"]);
      assert.equal(r3.code, 1, r3.text);
      assert.match(r3.text, /改名後的 \S+ 換過內容[\s\S]*沒有更動任何檔案/);
      assert.deepEqual(snapshot(d), before3);

      // 等確認提示時正式檔被換掉：停下，上次留下的暫存檔也不清
      const e = lost();
      writeFileSync(e.at("storage.json.tmp"), "上次中斷留下的假暫存");
      const r4 = await cli(e, ["reset"], [[/輸入 reset 繼續/, () => { writeFileSync(e.at("storage.json"), JSON.stringify({ refreshToken: "提示期間換上的假憑證" })); return "reset"; }]]);
      assert.equal(r4.code, 1, r4.text);
      assert.match(r4.text, /storage\.json 在確認之後換過內容，沒有更動任何檔案/);
      assert.equal(readFileSync(e.at("storage.json.tmp"), "utf8"), "上次中斷留下的假暫存");
      assert(!existsSync(e.at("reset.json")) && !all(e).some((f) => /\.locked-/.test(f)));

      const c = await stopped(lost, 0);
      writeFileSync(c.at("storage.json"), JSON.stringify({ refreshToken: "確認後才放進來的假憑證" }));
      const before2 = snapshot(c);
      const r2 = await cli(c, ["reset"], [[/輸入 reset 繼續/, "n"]]);
      assert.match(r2.text, /storage\.json 在確認之後換過內容[\s\S]*已取消/);
      assert.deepEqual(snapshot(c), before2);
    });

    await check("跨指令中斷：換鑰匙中斷後，換保管方式與 reset 擋住，重跑做完；換保管方式中斷後，換鑰匙照常做完", async () => {
      await killEverywhere(() => copy(ready), "rotate", (b) => assert.equal(needs(b, keyId(key)), 0), async (b) => {
        if (!cfg(b).old) return;
        const m = await run(b, "move", STORE);
        assert.notEqual(m.code, 0);
        assert.match(m.text, /rotate）還沒做完/);
        assert.match((await ok(b, "blocked")).out, /拿得到/);
      });
      const content = (await ok(ready, "dump", STORE)).out;
      await eachStep(() => copy(ready), async (b, at) => (await run(b, "move", { ENIL_TEST_KILL_AT: String(at), ...STORE })).killed, async (b) => {
        await ok(b, "rotate", STORE);
        assert.deepEqual([cfg(b).old, cfg(b).drop], [undefined, undefined]);
        assert.deepEqual((await ok(b, "dump", STORE)).out, content);
      });
    });

    await check("憑證是別把鑰匙加密的：不能說關好了，移走那個檔就關得掉", async () => {
      const b = await opened();
      writeFileSync(b.at("storage.json"), other.seal("storage", "{}"));
      const before = snapshot(b);
      const r = await ok(b, "off");
      assert.match(r.out.find((x: any) => basename(x.file) === "storage.json").error, /解不開/);
      assert.deepEqual(snapshot(b), before);
      rmSync(b.at("storage.json"));
      await ok(b, "off");
      assert.equal(cfg(b).on, false);
    });

    await check("還沒讀的提醒讀不到、解不開：不當成沒有，停在原本的狀態", async () => {
      const b = box();
      const before = snapshot(b);
      const r = await run(b, "on", { ENIL_TEST_FAIL: "readFileSync state.json" });
      assert.match(r.text, /還沒讀的提醒/);
      assert.deepEqual([cfg(b).on, readFileSync(b.at("state.json"), "base64")], [false, before[b.at("state.json")]]);
      writeFileSync(b.at("state.json"), '{"vip":[{');
      assert.match((await run(b, "on")).text, /還沒讀的提醒/);
      assert.equal(readFileSync(b.at("state.json"), "utf8"), '{"vip":[{');
      rmSync(b.at("state.json")); // 真的沒有這個檔才是沒有
      await ok(b, "on");
      for (const bad of [other.seal("state", "[]"), "enil2.abc.xyz"]) {
        writeFileSync(b.at("state.enc"), bad);
        const on = snapshot(b);
        const off = await ok(b, "off");
        assert.match(off.out.find((x: any) => basename(x.file) === "state.enc").error, /解不開/);
        assert.deepEqual(snapshot(b), on);
      }
      const c = await opened();
      assert.equal((await ok(c, "off", { ENIL_TEST_FAIL: "readFileSync state.enc" })).out.filter((x: any) => x.error).length, 1);
      assert.equal(cfg(c).on, true);
    });

    await check("上次中斷留下的明文：查得到，重跑或重新啟動會清掉，別的檔案不碰", async () => {
      for (const way of ["cli", "finish"]) {
        const b = await opened();
        const left = ["archive.jsonl.tmp", "archive.jsonl.plain-backup-1234567890123.tmp", join("imports", "c.jsonl.tmp"), join("imports", "removed", "a.jsonl.plain-backup.tmp")];
        const mineOwn = ["archive.jsonl.plain-backup-我的.tmp", "我的.tmp", join("imports", "我的.txt.tmp")];
        for (const f of [...left, ...mineOwn]) writeFileSync(b.at(f), "中斷的假訊息");
        writeFileSync(b.at("state.json"), JSON.stringify({ chats: [{ name: "假名字" }], vip: [] }));
        const status = await cli(b, ["status"]);
        for (const f of [...left, "state.json"]) assert(status.text.includes(basename(f)), `status 沒有 ${f}\n${status.text}`);
        if (way === "cli") {
          const r = await cli(b, ["enable"], [[/輸入 enable 繼續/, "enable"], [/略過請輸入 skip/, "skip"]]);
          assert.equal(r.code, 0, r.text);
          assert(!existsSync(b.at("state.json")));
        } else await ok(b, "finish"); // state.json 由 daemon 自己重寫
        assert.deepEqual(left.filter((f) => existsSync(b.at(f))), []);
        assert.deepEqual(mineOwn.filter((f) => !existsSync(b.at(f))), []);
      }
      if (process.platform === "win32") return;
      const b = await opened(); // Linux 開著時是指到記憶體檔案的捷徑
      writeFileSync(`${b.dir}.memory`, JSON.stringify({ chats: [{ name: "假名字" }], vip: [] }));
      fs.symlinkSync(`${b.dir}.memory`, b.at("state.json"));
      fs.appendFileSync(b.at("archive.jsonl"), msg(20) + "\n");
      await ok(b, "on");
      assert(fs.lstatSync(b.at("state.json")).isSymbolicLink());
    });

    await check("重跑時備份鑰匙：在自己這裡匯出，不會連到自己占住的位置", async () => {
      const b = await opened();
      fs.appendFileSync(b.at("archive.jsonl"), msg(20) + "\n");
      const file = join(root, "重跑的.enilkey");
      const r = await cli(b, ["enable"], [[/輸入 enable 繼續/, "enable"], [/略過請輸入 skip/, file], [/新密碼/, PASS], [/再輸入一次/, PASS]]);
      assert.equal(r.code, 0, r.text);
      assert(existsSync(file));
      isOn(b);
    });

    await check("同時執行好幾個指令：只有一個能做", async () => {
      const b = box();
      if (process.platform !== "win32") { // 上次被強制結束，留下沒人聽的 socket
        const p = spawn(process.execPath, ["-e", "require('net').createServer().listen(process.argv[1], () => process.kill(process.pid, 'SIGKILL'))", b.at("sock")]);
        await new Promise((r) => p.once("close", r));
        assert(existsSync(b.at("sock")));
      }
      const all = Array.from({ length: 4 }, () => {
        const p = spawn(process.execPath, ["--import", "tsx", "--import", "./vault-migrate.test.ts", "vault-cli.ts", "enable", "--store", "keyring"],
          { cwd: import.meta.dirname, env: env(b, { ENIL_TEST_TTY: "1", ENIL_TEST_SLOW: "1" }) });
        const x = { p, text: "" };
        for (const s of [p.stdout, p.stderr]) s.setEncoding("utf8").on("data", (d) => { x.text += d; });
        return x;
      });
      try {
        for (const end = Date.now() + 30_000; all.some((x) => !/輸入 enable 繼續|還在跑/.test(x.text)) && Date.now() < end;) await new Promise((r) => setTimeout(r, 50));
        assert.equal(all.filter((x) => /輸入 enable 繼續/.test(x.text)).length, 1, all.map((x) => x.text).join("\n--\n"));
        assert.equal(all.filter((x) => /還在跑/.test(x.text)).length, 3);
      } finally { for (const { p } of all) if (p.exitCode === null) { const gone = new Promise((r) => p.once("close", r)); p.kill(); await gone; } }
    });

    await check("用過舊版又混進明文：daemon 啟動時補完", async () => {
      const b = await opened();
      fs.appendFileSync(b.at("archive.jsonl"), msg(20) + "\n");
      const before = view(b);
      const r = await ok(b, "finish");
      assert.match(r.text, /archive\.jsonl 補加密了 1 筆/);
      assert.deepEqual(view(b), before);
      isOn(b);
    });

    await check("硬碟滿、檔案被占用：那個檔原封不動，其他照轉，之後能接著做完", async () => {
      for (const fail of ["writeFileSync archive.jsonl.tmp", "renameSync archive.jsonl.tmp", "writeFileSync archive.jsonl.plain-backup.tmp"]) {
        const b = box();
        const before = snapshot(b);
        const r = await ok(b, "on", { ENIL_TEST_FAIL: fail });
        assert.match(r.out[0].error, /硬碟滿/);
        assert.equal(readFileSync(b.at("archive.jsonl"), "base64"), before[b.at("archive.jsonl")]);
        assert(!existsSync(b.at("archive.jsonl.tmp")));
        assert.equal(sealedRows(b, "storage.json"), 1);
        // daemon 那條也一樣：只講，不當掉
        const again = await ok(b, "finish", { ENIL_TEST_FAIL: fail });
        assert.match(again.text, /還有明文，這次沒轉成/);
        await ok(b, "finish");
        isOn(b);
      }
      const b = await opened();
      const before = snapshot(b);
      const r = await ok(b, "off", { ENIL_TEST_FAIL: "renameSync archive.jsonl.tmp" });
      assert.match(r.out[0].error, /硬碟滿/);
      assert.equal(cfg(b).on, true, "沒全部解回來不能關");
      assert.equal(readFileSync(b.at("archive.jsonl"), "base64"), before[b.at("archive.jsonl")]);
      await ok(b, "off");
      if (process.platform === "win32") { // 真的被別的程式開著
        const c = box();
        const raw = readFileSync(c.at("archive.jsonl"), "base64");
        const fd = fs.openSync(c.at("archive.jsonl"), "r");
        const busy = await ok(c, "on");
        fs.closeSync(fd);
        assert.match(busy.out[0].error, /EPERM|EBUSY|EACCES/);
        assert.equal(readFileSync(c.at("archive.jsonl"), "base64"), raw);
      }
    });

    await check("明文備份：重開機後、全部解得開、內容都在，才刪", async () => {
      const boot = bootId();
      assert(boot && boot === bootId(), "這個平台查不出開機編號");
      const b = await opened();
      const plain = b.at("archive.jsonl.plain-backup");
      const rebooted = (x: Box, plainBoot?: string) => writeFileSync(x.at("vault.json"), JSON.stringify({ ...cfg(x), plainBoot }));
      assert.equal(cfg(b).plainBoot, boot);
      assert.match((await ok(b, "finish")).text, /重開機後/);
      rebooted(b); // 不知道是哪次開機留的：當成這次，不刪
      await ok(b, "finish");
      assert.equal(cfg(b).plainBoot, boot);
      assert(existsSync(plain));
      // 有一行解不開：不刪
      const bad = copy(b);
      fs.appendFileSync(bad.at("archive.jsonl"), other.seal("archive", msg(30)) + "\n");
      rebooted(bad, "上一次開機");
      assert.match((await ok(bad, "finish")).text, /有幾行解不開/);
      assert(existsSync(bad.at("archive.jsonl.plain-backup")));
      // 備份有存檔沒有的內容：自動的、clean 都不刪
      const more = copy(b);
      fs.appendFileSync(more.at("archive.jsonl.plain-backup"), msg(31) + "\n");
      rebooted(more, "上一次開機");
      assert.match((await ok(more, "finish")).text, /沒有刪/);
      assert.equal((await ok(more, "clean")).out.kept.length, 1);
      rmSync(more.at("archive.jsonl"));
      assert.equal((await ok(more, "clean")).out.kept.length, 1);
      assert(existsSync(more.at("archive.jsonl.plain-backup")));
      assert.equal(fs.readdirSync(bad.at("imports")).filter((f) => f.includes("plain-backup")).length, 0, "匯入的批次自己解得開，不受存檔影響");
      // 條件都到齊
      rebooted(b, "上一次開機");
      assert.match((await ok(b, "finish")).text, /已刪掉.*刪掉不等於清乾淨/);
      assert(!existsSync(plain));
    });

    await check("匯入批次的明文備份：改對應、撤回都認得同一批；訊息不同就留著", async () => {
      const b = await opened();
      const vault = vaultOf(ringKey(b));
      const write = (f: string, rows: string[]) => writeFileSync(b.at(join("imports", f)), rows.map((r) => vault.seal("import", r) + "\n").join(""));
      const left = () => readdirSync(b.at("imports"), { recursive: true }).map(String).filter((f) => f.includes("plain-backup")).map((f) => basename(f)).sort();
      assert.deepEqual(left(), ["a.jsonl.plain-backup", "b.jsonl.plain-backup"]);
      write("a.jsonl", [HEAD, msg(11)]); // 少一則
      assert.match((await ok(b, "clean")).out.kept.join(), /a\.jsonl/);
      assert.deepEqual(left(), ["a.jsonl.plain-backup"]);
      rmSync(b.at(join("imports", "a.jsonl"))); // 哪裡都沒有這一批
      assert.equal((await ok(b, "clean")).out.kept.length, 1);
      write(join("removed", "a.jsonl"), [HEAD.replace('"c1"', '"c2"'), msg(11), msg(12)]); // 改過對應，又撤回
      writeFileSync(b.at("vault.json"), JSON.stringify({ ...cfg(b), plainBoot: "上一次開機" }));
      await ok(b, "finish");
      assert.deepEqual(left(), []);
    });

    await check("關閉做到一半硬碟滿：照實說哪些解回了，請人重跑", async () => {
      const b = await opened();
      const r = await cli(b, ["disable"], [[/輸入 disable 繼續/, "disable"]], { ENIL_TEST_FAIL: "writeFileSync catchup.json.tmp" });
      assert.equal(r.code, 1, r.text);
      assert.equal(cfg(b).on, true);
      assert.equal(sealedRows(b, "archive.jsonl"), 0, "archive 先轉，已經解回了");
      assert.match(r.text, /已解回[^\n]*archive\.jsonl/);
      assert.match(r.text, /沒完成[^\n]*catchup\.json/);
      assert.match(r.text, /再執行一次 disable/);
      assert.doesNotMatch(r.text, /什麼都沒有改|移到別的資料夾/);
      await ok(b, "off");
      assert.equal(cfg(b).on, false);
    });

    for (const [fail, what] of [["writeFileSync state.json.tmp", "state.json"], ["renameSync vault.json", "vault.json"]]) {
      await check(`關閉的最後一步（${what}）失敗：說哪些已解回、哪步沒完成，維持開著`, async () => {
        const b = await opened();
        const r = await cli(b, ["disable"], [[/輸入 disable 繼續/, "disable"]], { ENIL_TEST_FAIL: fail });
        assert.equal(r.code, 1, r.text);
        assert.equal(cfg(b).on, true);
        assert.match(r.text, /已解回[^\n]*archive\.jsonl/);
        assert.match(r.text, new RegExp(`沒完成[^\\n]*${what.replace(".", "\\.")}`));
        assert.match(r.text, /再執行一次 disable/);
        await ok(b, "off");
        assert.equal(cfg(b).on, false);
      });
    }

    await check("設定已關閉、存檔卻有別把鑰匙的密文：不叫人刪正式檔，原檔不動", async () => {
      const b = box(true); // on=false，存檔混著明文、自己的密文與別把鑰匙的
      const before = snapshot(b);
      const r = await cli(b, ["disable"], [[/輸入 disable 繼續/, "disable"]]);
      assert.equal(r.code, 1, r.text);
      assert.match(r.text, /設定已關閉，但以下資料還沒解回/);
      assert.match(r.text, /archive\.jsonl：有 \d+ 行解不開（第 /);
      assert.match(r.text, /放進另一個[\s\S]*import-key/);
      assert.doesNotMatch(r.text, /可以自己刪掉|舊版也讀得到/);
      assert.deepEqual(snapshot(b), before);
    });

    await check("關閉後清 state.enc 失敗：說已關閉、清理沒完成", async () => {
      const b = await opened();
      const r = await cli(b, ["disable"], [[/輸入 disable 繼續/, "disable"]], { ENIL_TEST_FAIL: "rmSync state.enc" });
      assert.equal(cfg(b).on, false);
      assert.match(r.text, /已經關閉/);
      assert.match(r.text, /清理沒完成[^\n]*state\.enc/);
      assert.doesNotMatch(r.text, /還開著/);
    });

    await check("匯入批次的第一行解不開：備份留著；只改對應的照刪", async () => {
      const b = await opened();
      const [, ...rest] = readFileSync(b.at(join("imports", "a.jsonl")), "utf8").split("\n");
      writeFileSync(b.at(join("imports", "a.jsonl")), [other.seal("import", HEAD), ...rest].join("\n"));
      writeFileSync(b.at("vault.json"), JSON.stringify({ ...cfg(b), plainBoot: "上一次開機" }));
      await ok(b, "finish");
      assert(existsSync(b.at(join("imports", "a.jsonl.plain-backup"))), "第一行壞了，整批讀不了，明文是唯一能救的");
      assert(!existsSync(b.at(join("imports", "removed", "b.jsonl.plain-backup"))));
    });

    await check("真的刪掉一批時備份刪不掉：正式檔留著，重試就刪乾淨", async () => {
      const b = await opened();
      const r = await run(b, "delete", { ENIL_TEST_FAIL: "rmSync b.jsonl.plain-backup" }, ["b"]);
      assert.notEqual(r.code, 0);
      assert(existsSync(b.at(join("imports", "removed", "b.jsonl"))), "備份沒刪掉之前不能先刪正式檔");
      assert.equal((await run(b, "delete", {}, ["b"])).code, 0);
      assert(!existsSync(b.at(join("imports", "removed", "b.jsonl"))));
      assert(!existsSync(b.at(join("imports", "removed", "b.jsonl.plain-backup"))));
    });

    await check("真的刪掉一批：它的明文備份也刪，別批的不碰", async () => {
      const b = await opened();
      writeFileSync(b.at(join("imports", "removed", "bb.jsonl.plain-backup")), "別批");
      writeFileSync(b.at(join("imports", "b.jsonl.plain-backup-1234567890123")), "同一批，撤回前留的");
      assert.equal((await run(b, "delete", {}, ["b"])).code, 0);
      assert(!existsSync(b.at(join("imports", "removed", "b.jsonl"))));
      assert.deepEqual(readdirSync(b.at("imports"), { recursive: true }).map(String).filter((f) => f.includes("plain-backup")).map((f) => basename(f)).sort(),
        ["a.jsonl.plain-backup", "bb.jsonl.plain-backup"]);
    });

    await check("匯入的其中一個資料夾列不出來：另一個照常處理", async () => {
      const b = box(true, false); // 已經有鑰匙：還沒有鑰匙時看不全就不建新的，那是另一回事
      rmSync(b.at(join("imports", "removed")), { recursive: true });
      writeFileSync(b.at(join("imports", "removed")), "");
      const r = await ok(b, "on");
      assert.equal(r.out.filter((x: any) => x.error).length, 1);
      assert.equal(sealedRows(b, join("imports", "a.jsonl")), 3);
      assert.match((await cli(b, ["status"])).text, /a\.jsonl：明文 0 筆，加密 3 筆[\s\S]*讀不了/);
    });

    await check("查狀態：沒有設定卻有密文、資料夾還不存在", async () => {
      const b = box(true);
      rmSync(b.at("vault.json"));
      const r = await cli(b, ["status"]);
      assert.equal(r.code, 0);
      assert.match(r.text, /沒有 vault\.json[\s\S]*import-key/);
      assert.doesNotMatch(r.text, /都是明文/);
      const none = { dir: join(root, "沒有"), at: (f: string) => join(root, "沒有", f) };
      const empty = await cli(none, ["status"]);
      assert.equal(empty.code, 0, empty.text);
      assert(!existsSync(none.dir));
    });

    await check("五萬則在 Windows 五秒內轉完", async () => {
      const b = box();
      writeFileSync(b.at("archive.jsonl"), Array.from({ length: 50_000 }, (_, i) => msg(i, "假訊息".repeat(30)) + "\n").join(""));
      const r = await ok(b, "on");
      assert.equal(r.out[0].changed, 50_000);
      console.log(`　　　${Math.round(r.ms)} 毫秒`);
      if (process.platform === "win32") assert(r.ms < 5_000, `${r.ms} 毫秒`); // GitHub 的 Intel Mac 特別慢，只看有沒有轉完
    });

    await check("鑰匙檔在同一顆硬碟：要同意才收，同意記在設定裡", async () => {
      if (process.platform === "win32") return;
      const b = box();
      const file = join(root, "key");
      writeFileSync(file, key.toString("base64"), { mode: 0o600 });
      const extra = { ENIL_KEY_FILE: file };
      const before = snapshot(b);
      const no = await cli(b, ["enable", "--store", "file"], [[/輸入 enable 繼續/, "enable"]], extra);
      assert.equal(no.code, 1);
      assert.match(no.text, /--accept-same-disk/);
      assert.deepEqual(snapshot(b), before);
      const yes = await cli(b, ["enable", "--store", "file", "--accept-same-disk"], [[/輸入 enable 繼續/, "enable"], [/略過請輸入 skip/, "skip"]], extra);
      assert.equal(yes.code, 0, yes.text);
      assert.deepEqual([cfg(b).on, cfg(b).acceptSameDisk], [true, true]);
      await ok(b, "finish", extra); // daemon 不必再問一次
      assert.match((await cli(b, ["status"], [], extra)).text, /拿得到嗎：可以/);
    });

    await check("指令：沒有確認不動檔案，開、查、備份、清、關整套走一遍", async () => {
      const b = box();
      const before = snapshot(b);
      assert.match((await cli(b, ["status"])).text, /沒有開.*明文/);
      const no = await cli(b, ["enable", "--store", "keyring"], [[/輸入 enable 繼續/, "y"]]);
      assert.equal(no.code, 1);
      for (const tool of [/TUI/, /jq/, /--follow/, /cc-mods-enil/, /state\.json/]) assert.match(no.text, tool);
      assert.deepEqual([snapshot(b), existsSync(`${b.dir}.ring`)], [before, false]);
      const yes = await cli(b, ["enable", "--store", "keyring"], [[/輸入 enable 繼續/, "enable"], [/略過請輸入 skip/, "skip"]]);
      assert.equal(yes.code, 0, yes.text);
      assert.match(yes.text, /刪掉不等於清乾淨/);
      isOn(b);
      const status = await cli(b, ["status"]);
      assert.equal(status.code, 0);
      for (const line of [/加密：開著/, /系統保管處/, /都擋不住/, /還沒有備份/, /archive\.jsonl：明文 0 筆，加密 3 筆/, /明文存檔還在/]) assert.match(status.text, line);
      const file = join(root, "假的.enilkey");
      const saved = await cli(b, ["export-key", file], [[/新密碼/, PASS], [/再輸入一次/, PASS]]);
      assert.equal(saved.code, 0, saved.text);
      assert.match((await cli(b, ["status"])).text, /金鑰備份：有/);
      writeFileSync(b.at("vault.json"), JSON.stringify({ ...cfg(b), backup: { kid: "00000000", at: "2026-01-01" } }));
      const old = await cli(b, ["status"]);
      assert.match(old.text, /過期了/);
      assert.equal((await cli(b, ["clean"], [[/輸入 clean 繼續/, "n"]])).code, 1);
      assert(existsSync(b.at("archive.jsonl.plain-backup")));
      assert.equal((await cli(b, ["clean"], [[/輸入 clean 繼續/, "clean"]])).code, 0);
      assert(!existsSync(b.at("archive.jsonl.plain-backup")));
      assert.equal((await cli(b, ["disable"], [[/輸入 disable 繼續/, ""]])).code, 1);
      assert.equal(cfg(b).on, true);
      const off = await cli(b, ["disable"], [[/輸入 disable 繼續/, "disable"]]);
      assert.equal(off.code, 0, off.text);
      for (const f of FILES) assert.equal(readFileSync(b.at(f), "base64"), before[b.at(f)], f);
      assert.equal((await cli(b, ["enable", "--accept-same-disk"])).code, 2);
    });

    await check("開機密碼：開、關都要輸入，設定裡找不到密碼", async () => {
      const b = box();
      const before = snapshot(b);
      const boot: [RegExp, string] = [/開機密碼：/, PASS];
      const on = await cli(b, ["enable", "--store", "passphrase"], [[/輸入 enable 繼續/, "enable"], [/新密碼/, PASS], [/再輸入一次/, PASS], [/略過請輸入 skip/, "skip"]]);
      assert.equal(on.code, 0, on.text);
      assert.match(on.text, /要執行 unlock/);
      assert.deepEqual(leaks(b, PASS), []);
      const wrong = await cli(b, ["disable"], [[/輸入 disable 繼續/, "disable"], [/開機密碼：/, "打錯的密碼"]]);
      assert.equal(wrong.code, 1);
      assert.equal(cfg(b).on, true);
      const off = await cli(b, ["disable"], [[/輸入 disable 繼續/, "disable"], boot]);
      assert.equal(off.code, 0, off.text);
      for (const f of FILES) assert.equal(readFileSync(b.at(f), "base64"), before[b.at(f)], f);
    });

    // 真的 systemd：只有 systemd 256 以上、服務有開的 Linux 會走到開啟那條（CI 的 ubuntu-26.04），其餘的要講清楚並停住。
    await check("systemd：夠新就交給它保管，不夠就說明並停住", async () => {
      const b = box();
      const before = snapshot(b);
      const host = (await import("./vault-store.js")).probeHost();
      if ((host.systemd ?? 0) >= 256 && host.userCreds) {
        const on = await cli(b, ["enable", "--store", "systemd"], [[/輸入 enable 繼續/, "enable"], [/略過請輸入 skip/, "skip"]]);
        assert.equal(on.code, 0, on.text);
        assert.equal(cfg(b).store, "systemd");
        assert.ok(existsSync(b.at(`key-${cfg(b).id}.cred`)));
        const off = await cli(b, ["disable"], [[/輸入 disable 繼續/, "disable"]]);
        assert.equal(off.code, 0, off.text);
        for (const f of FILES) assert.equal(readFileSync(b.at(f), "base64"), before[b.at(f)], f);
        return;
      }
      const r = await cli(b, ["enable", "--store", "systemd"]);
      assert.equal(r.code, 1);
      assert.match(r.text, process.platform === "linux" ? /鑰匙不能放在 systemd。沒有更動任何檔案。\n.*passphrase/s : /只有 Linux 有/);
      assert.deepEqual(snapshot(b), before);
    });

    // 假的 systemctl 報版本，其他都是這台真的狀況。只在 Linux 跑。
    if (process.platform === "linux") {
      const bin = mkdtempSync(join(tmpdir(), "enil-fake-systemctl-"));
      const as = (v: number) => { writeFileSync(join(bin, "systemctl"), `#!/bin/sh\necho "systemd ${v} (假的)"\n`, { mode: 0o755 }); return { PATH: `${bin}:${process.env.PATH}`, ENIL_KEY_FILE: "", CREDENTIALS_DIRECTORY: "" }; };
      const steps = [/1\. 準備鑰匙.*\n.*set -o noclobber.*head -c 32.*> \/dev\/shm\/enil-key\)/, /2\. 開啟加密.*\n.*enable --store file/, /3\. .*交給 systemd.*\n.*sudo systemd-creds encrypt --name=enil-key/, /4\. 停掉原本的 user service.*\n.*disable --now enil/, /5\. 安裝系統服務.*\n.*enil-system\.service \| sudo tee \/etc\/systemd\/system\/enil\.service/, /6\. 啟用.*\n.*sudo systemctl enable --now enil/];
      const inOrder = (text: string, from = 0) => { let at = -1; for (const s of steps.slice(from)) { const m = s.exec(text); assert.ok(m && m.index > at, `步驟順序不對：${s}\n${text}`); at = m!.index; } };

      await check("systemd 255：--store systemd 與沒有鑰匙檔的 --store file 都印出 sudo 步驟並停住", async () => {
        const b = box();
        const before = snapshot(b);
        const sd = await cli(b, ["enable", "--store", "systemd"], [], as(255));
        assert.equal(sd.code, 1);
        assert.match(sd.text, /systemd 是 255，一般使用者要 256 以上/);
        inOrder(sd.text);
        const file = await cli(b, ["enable", "--store", "file"], [], as(252));
        assert.equal(file.code, 1);
        assert.match(file.text, /還沒有鑰匙檔，沒有更動任何檔案/);
        inOrder(file.text);
        assert.doesNotMatch(sd.text + file.text, /輸入 enable 繼續/); // 還沒問就停
        assert.deepEqual(snapshot(b), before);
      });

      // 開啟成功後印的交付指令要用實際的鑰匙檔：教學暫存檔才叫人刪，自訂的不刪
      const enableWith = async (key: string) => {
        const b = box();
        writeFileSync(key, Buffer.alloc(32, 7).toString("base64") + "\n", { mode: 0o600, flag: "wx" }); // 已經有就失敗，不覆寫
        try {
          const on = await cli(b, ["enable", "--store", "file"], [[/輸入 enable 繼續/, "enable"], [/略過請輸入 skip/, "skip"]], { ...as(255), ENIL_KEY_FILE: key });
          assert.equal(on.code, 0, on.text);
          assert.equal(cfg(b).store, "file");
          inOrder(on.text, 2);
          assert.doesNotMatch(on.text, /1\. 準備鑰匙/);
          const deliver = /3\. .*\n(.*)/.exec(on.text)![1];
          // 交給真的 sh 解析：sudo 換成印出參數的函式，來源要是一個參數、而且等於原路徑
          const run = deliver.slice(deliver.indexOf("sudo systemd-creds")).replace(/ && rm .*$/, "");
          const args = execFileSync("sh", ["-c", `sudo() { printf '%s\\0' "$@"; }; ${run}`], { encoding: "utf8" }).split("\0").slice(0, -1);
          assert.deepEqual(args, ["systemd-creds", "encrypt", "--name=enil-key", key, "/etc/credstore.encrypted/enil-key"], deliver);
          return { b, deliver };
        } finally { rmSync(key, { force: true }); }
      };
      await check("systemd 255：用教學的暫存鑰匙檔開啟，交付這個檔後刪掉", async () => {
        if (existsSync("/dev/shm/enil-key")) throw new Error("/dev/shm/enil-key 已經存在，不覆寫，這項沒跑");
        const { deliver } = await enableWith("/dev/shm/enil-key");
        assert.match(deliver, /&& rm \/dev\/shm\/enil-key$/);
      });
      for (const [what, name] of [["含空格", "enil test key"], ["含單引號", "enil's key"]]) {
        await check(`systemd 255：自訂鑰匙檔的路徑${what}，交付指令還是同一個參數`, async () => {
          const { deliver } = await enableWith(join("/dev/shm", `${name}-${process.pid}`));
          assert.doesNotMatch(deliver, /rm /);
        });
      }
      await check("systemd 255：用自訂的鑰匙檔開啟，交付那個檔、不叫人刪；之後 move、import-key 到 systemd 不給六步", async () => {
        const key = join("/dev/shm", `enil-test-key-${process.pid}`);
        const { b, deliver } = await enableWith(key);
        assert.doesNotMatch(deliver, /rm /);
        assert.doesNotMatch(deliver, /\/dev\/shm\/enil-key\b/);
        const before = snapshot(b);
        for (const args of [["move", "--store", "systemd"], ["import-key", join(b.dir, "沒有這個.enilkey"), "--store", "systemd"]]) {
          const r = await cli(b, args, [], as(255));
          assert.equal(r.code, 1, r.text);
          assert.match(r.text, /systemd 是 255.*\n這裡可以改用 --store passphrase/);
          assert.doesNotMatch(r.text, /準備鑰匙|開啟加密（/);
        }
        assert.deepEqual(snapshot(b), before);
      });
      await check("ENIL_KEY_FILE 指到不存在的檔：先報錯，不問確認、不教重建", async () => {
        const b = box();
        const before = snapshot(b);
        const r = await cli(b, ["enable", "--store", "file"], [], { ...as(255), ENIL_KEY_FILE: join(b.dir, "不存在的鑰匙") });
        assert.equal(r.code, 1);
        assert.match(r.text, /ENIL_KEY_FILE 指到的檔不存在/);
        assert.doesNotMatch(r.text, /輸入 enable 繼續|準備鑰匙/);
        assert.deepEqual(snapshot(b), before);
      });

      if (!existsSync("/run/systemd/io.systemd.Credentials")) {
        await check("systemd 259 但加解密服務沒開：說服務沒開，不說版本太舊", async () => {
          const b = box();
          const before = snapshot(b);
          const r = await cli(b, ["enable", "--store", "systemd"], [], as(259));
          assert.equal(r.code, 1);
          assert.match(r.text, /systemd 259 夠新，但它的加解密服務沒有開/);
          assert.doesNotMatch(r.text, /太舊|255/);
          assert.deepEqual(snapshot(b), before);
        });
      }
      rmSync(bin, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
  if (failed.length) { console.log(`沒過：${failed.join("、")}`); process.exitCode = 1; } else console.log("ok");
}
