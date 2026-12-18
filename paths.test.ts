// 平台差異的自我檢查：npx tsx paths.test.ts
//
// 守的是兩件事：Linux／macOS 的 socket 位置不能變；Windows 上一個狀態目錄對一條 pipe ——
// 兩個帳號不能撞在一起，同一個目錄的不同寫法也不能變成兩條。

import assert from "node:assert";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerHooks } from "node:module";
import { createServer } from "node:net";
import { expandHome, listenAlone, replaceFile, sockPaths } from "./paths.js";

// 子程序：裝成沒有 node:sqlite 的舊版 node，接手上次留下的 socket
if (process.argv[2] === "old-node") {
  registerHooks({ resolve: (name, ctx, next) => { if (name === "node:sqlite") throw new Error("No such built-in module: node:sqlite"); return next(name, ctx); } });
  const server = createServer();
  await listenAlone(server, process.argv[3]);
  console.log("接手了");
  server.close();
  process.exit(0);
}

// 在 Windows 上跑時 join() 會給反斜線，換回來才能比。
const slash = (p: string) => p.replaceAll("\\", "/");
for (const platform of ["linux", "darwin"]) {
  assert.equal(slash(sockPaths("/home/u/.local/state/enil", platform)[0]), "/home/u/.local/state/enil/sock");
  assert.equal(sockPaths("/srv/Enil-B", platform).length, 1);
  assert.equal(slash(sockPaths("/srv/Enil-B", platform)[0]), "/srv/Enil-B/sock");
  assert.equal(expandHome("~/a.png", platform, "/home/u"), "/home/u/a.png");
  assert.equal(expandHome("~\\a.png", platform, "/home/u"), "~\\a.png"); // 反斜線是檔名的一部分
}

{
  const home = "Q:\\Users\\u";
  assert.equal(expandHome("~\\a.png", "win32", home), "Q:\\Users\\u\\a.png");
  assert.equal(expandHome("~/a.png", "win32", home), "Q:\\Users\\u/a.png");
  assert.equal(expandHome("~", "win32", home), home);
  assert.equal(expandHome("~other\\a.png", "win32", home), "~other\\a.png");
}

const tmp = mkdtempSync(join(tmpdir(), "enil-paths-"));
try {
  writeFileSync(join(tmp, "a"), "new");
  writeFileSync(join(tmp, "b"), "old");
  replaceFile(join(tmp, "a"), join(tmp, "b")); // 覆蓋已存在的檔案
  assert.equal(readFileSync(join(tmp, "b"), "utf8"), "new");
  assert.throws(() => replaceFile(join(tmp, "沒有"), join(tmp, "b")), /ENOENT/);

  if (process.platform !== "win32") {
    // 舊版 node（沒有 sqlite）：上次被強制結束留下的 socket 也要能接手，沒開加密的人不能因此起不來
    const sock = join(tmp, "sock");
    const dead = spawn(process.execPath, ["-e", "require('net').createServer().listen(process.argv[1], () => process.kill(process.pid, 'SIGKILL'))", sock]);
    await once(dead, "close");
    const child = spawn(process.execPath, ["--import", "tsx", import.meta.filename, "old-node", sock], { cwd: import.meta.dirname });
    let out = "";
    for (const s of [child.stdout, child.stderr]) s.setEncoding("utf8").on("data", (d) => { out += d; });
    const [code] = await once(child, "close");
    assert.equal(code, 0, out);
    assert.match(out, /接手了/);
  }

  if (process.platform === "win32") {
    const DEFAULT = "\\\\.\\pipe\\enil-default";
    const pipes = (dir: string, home = join(tmp, "nobody")) => sockPaths(dir, "win32", home);
    const make = (...parts: string[]) => { const d = join(tmp, ...parts); mkdirSync(d, { recursive: true }); return d; };

    // 不同資料夾一定不同名。第一組轉小寫後一模一樣（U+0130 與 i＋U+0307），但檔案系統當成兩個。
    const dotted = make("\u0130"), plain = make("i\u0307");
    assert.equal("\u0130".toLowerCase(), "i\u0307");
    assert.notEqual(pipes(dotted)[0], pipes(plain)[0]);

    // 同一個資料夾的各種寫法是同一條：大小寫、斜線、.. 、連結。
    const real = make("Real", "enil");
    const own = pipes(real);
    assert.equal(own.length, 1);
    assert.match(own[0], /^\\\\\.\\pipe\\enil-[0-9a-f]+-[0-9a-f]+$/);
    symlinkSync(join(tmp, "Real"), join(tmp, "link"), "junction");
    for (const same of [real.toUpperCase(), slash(real) + "/", join(tmp, "x") + "\\..\\Real\\enil", join(tmp, "link", "enil")]) {
      assert.deepEqual(pipes(same), own);
    }

    // 預設只看實際資料夾。預設的也要聽自己的識別碼：家目錄不同的人開同一個資料夾，會撞在那條上。
    const home = make("Home"), def = make("Home", ".local", "state", "enil");
    const asDefault = pipes(def, home);
    assert.equal(asDefault[0], DEFAULT);
    assert.deepEqual(pipes(def.toUpperCase(), home), asDefault);
    assert.deepEqual(pipes(def), [asDefault[1]]);
    assert.ok(!pipes(real, home).includes(DEFAULT));

    // 改 USERPROFILE 不會改變誰是預設。
    const saved = process.env.USERPROFILE;
    process.env.USERPROFILE = home;
    try { assert.notEqual(sockPaths(def)[0], DEFAULT); } finally { process.env.USERPROFILE = saved; }

    // 還沒建：算得出來、每次一樣，也不會是別人的。
    const missing = join(tmp, "missing");
    assert.deepEqual(pipes(missing), pipes(missing));
    assert.match(pipes(missing)[0], /enil-none-/);

    // 目標被別的程式鎖住（不分享刪除）：放開之後要換得成，不是直接失敗。
    writeFileSync(join(tmp, "c"), "newer");
    const holder = spawn("powershell.exe", ["-NoProfile", "-Command",
      "$f=[IO.File]::Open($env:LOCK_FILE,'Open','Read','Read');'locked';[Threading.Thread]::Sleep(200);$f.Close()"],
      { env: { ...process.env, LOCK_FILE: join(tmp, "b") } });
    await once(holder.stdout, "data");
    replaceFile(join(tmp, "c"), join(tmp, "b"));
    assert.equal(readFileSync(join(tmp, "b"), "utf8"), "newer");
    await once(holder, "close");
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log("paths ok");
