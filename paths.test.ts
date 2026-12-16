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
import { expandHome, replaceFile, sockPath } from "./paths.js";

// 在 Windows 上跑時 join() 會給反斜線，換回來才能比。
const slash = (p: string) => p.replaceAll("\\", "/");
for (const platform of ["linux", "darwin"]) {
  assert.equal(slash(sockPath("/home/u/.local/state/enil", platform, "/home/u")), "/home/u/.local/state/enil/sock");
  assert.equal(slash(sockPath("/srv/Enil-B", platform, "/home/u")), "/srv/Enil-B/sock");
  assert.equal(expandHome("~/a.png", platform, "/home/u"), "/home/u/a.png");
  assert.equal(expandHome("~\\a.png", platform, "/home/u"), "~\\a.png"); // 反斜線是檔名的一部分
}

// Windows：用不存在的磁碟路徑，哪個平台跑都一樣。
{
  const home = "Q:\\Users\\u";
  const pipe = (dir: string) => sockPath(dir, "win32", home);
  const DEFAULT = "\\\\.\\pipe\\enil-default";
  assert.equal(pipe("Q:\\Users\\u\\.local\\state\\enil"), DEFAULT);
  assert.equal(pipe("q:/users/U/.local/state/enil/"), DEFAULT); // 明講預設目錄也是同一個帳號
  const a = pipe("Q:\\enil-a"), b = pipe("Q:\\enil-b");
  assert.match(a, /^\\\\\.\\pipe\\enil-[0-9a-f]{16}$/);
  assert.notEqual(a, b);
  assert.equal(pipe("q:/ENIL-A/"), a);
  assert.equal(pipe("Q:\\x\\..\\enil-a"), a);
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

  if (process.platform === "win32") {
    // 目錄建好前後、從連結進去，都要是同一條 pipe。
    const real = join(tmp, "Real");
    const before = sockPath(join(real, "enil"));
    mkdirSync(join(real, "enil"), { recursive: true });
    assert.equal(sockPath(join(real, "enil")), before);
    symlinkSync(real, join(tmp, "link"), "junction");
    assert.equal(sockPath(join(tmp, "link", "enil")), before);

    // 目標被別的程式鎖住（不分享刪除）：放開之後要換得成，不是直接失敗。
    writeFileSync(join(tmp, "c"), "newer");
    const holder = spawn("powershell.exe", ["-NoProfile", "-Command",
      "$f=[IO.File]::Open($env:LOCK_FILE,'Open','Read','Read');'locked';Start-Sleep -Milliseconds 200;$f.Close()"],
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
