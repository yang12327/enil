// CLI 輸出與斷線的自我檢查：npx tsx cli.test.ts
//
// 用假的 daemon，不碰 LINE。守的是：斷線不能看起來像成功，下游（例如 head）先關掉時不要噴錯。

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
const dir = mkdtempSync(join(tmpdir(), "enil-cli-"));
process.env.ENIL_STATE_DIR = dir;

import assert from "node:assert";
const { ARCHIVE_FILE, SOCK } = await import("./paths.js");

/** 跑 CLI。closeAfter 開著時，收到第一段輸出就把它的 stdout 關掉，像 head 那樣。 */
function cli(args: string[], closeAfter = false) {
  return new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const p = spawn(process.execPath, ["--import", "tsx", "cli.ts", ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    p.stdout.on("data", (d) => { out += d; if (closeAfter) p.stdout.destroy(); });
    p.stderr.on("data", (d) => { err += d; });
    p.on("close", (code) => resolve({ code, out, err }));
  });
}
/** 開一個假 daemon，收到請求就交給 reply，跑完 run 關掉。 */
async function withDaemon<T>(reply: (s: Socket, req: string) => void, run: () => Promise<T>): Promise<T> {
  const server = createServer((s) => { s.on("error", () => {}); s.once("data", (d) => reply(s, String(d))); });
  await new Promise<void>((r) => server.listen(SOCK, r));
  try { return await run(); } finally { await new Promise((r) => server.close(r)); }
}

const line = JSON.stringify({ id: "1", chat: "c", fromName: "a", text: "x".repeat(1000), time: 1 });
try {
  // 回到一半、或什麼都沒回就斷線
  for (const part of ['{"ok":true,"data":{"lines":["半', ""]) {
    for (const cmd of [["archive"], ["search", "x"], ["state"]]) {
      const r = await withDaemon((s) => s.end(part), () => cli(cmd));
      assert.equal(r.code, 1, cmd[0]);
      assert.match(r.out + r.err, /連線斷了/);
      if (cmd[0] === "archive") assert.equal(r.out, "");
    }
  }

  // 有幾行解不開：其他的照印，但要講出來，失敗代碼是 1
  for (const cmd of [["archive"], ["search", "x"]]) {
    const r = await withDaemon((s) => s.end('{"ok":true,"data":{"lines":["一行"],"messages":[],"unreadable":2}}\n'), () => cli(cmd));
    assert.equal(r.code, 1, cmd[0]);
    assert.match(r.err, /2 行加密過但解不開/);
    if (cmd[0] === "archive") assert.equal(r.out, "一行\n");
  }

  // 下游先關掉：一次性輸出、持續輸出都安靜結束
  writeFileSync(ARCHIVE_FILE, (line + "\n").repeat(20_000));
  const once = await cli(["archive"], true);
  assert.deepEqual([once.code, once.err], [0, ""]);
  const follow = await withDaemon((s) => {
    s.write('{"ok":true,"data":{"lines":[]}}\n');
    const t = setInterval(() => s.write(JSON.stringify({ event: "archive", data: line }) + "\n"), 20);
    s.on("close", () => clearInterval(t));
  }, () => cli(["archive", "--follow"], true));
  assert.deepEqual([follow.code, follow.err], [0, ""]);

  // 匯入：沒有 --yes 只預覽；參數看不懂就不送出去
  const asked: any[] = [];
  const ask = (...args: string[]) => withDaemon((s, req) => { asked.push(JSON.parse(req)); s.end('{"ok":true,"data":{}}\n'); }, () => cli(args));
  assert.equal((await ask("import", "a.txt", "--person", "A=B=u1", "--name", "甲", "--name", "乙", "--shift-hours=-1")).code, 2);
  assert.equal((await ask("import", "a.txt", "--me", "", "--yes")).code, 0);
  assert.equal((await ask("import-edit", "x1", "--separate")).code, 2);
  assert.equal((await ask("import-edit", "x1", "--separate", "--yes")).code, 0);
  assert.deepEqual(asked, [
    { cmd: "importPreview", path: resolve("a.txt"), people: { "A=B": "u1" }, names: ["甲", "乙"], shiftHours: -1 },
    { cmd: "importRun", path: resolve("a.txt"), me: "" },
    { cmd: "importEdit", import: "x1", separate: true, preview: true },
    { cmd: "importEdit", import: "x1", separate: true, preview: false },
  ]);
  for (const bad of [["import"], ["import", "a", "--shift-hours", "x"], ["import", "a", "--person", "甲"], ["import", "a", "--yse"], ["archive", "--follow", "--imported"], ["import-remove"]]) {
    assert.equal((await ask(...bad)).code, 2, bad.join(" "));
  }
  assert.equal(asked.length, 4);
  const short = await withDaemon((s) => s.end('{"ok":true,"data":[],"missingImports":[{"import":"x1","error":"說明壞了"}]}\n'), () => cli(["read", "c1"]));
  assert.match(short.err, /少了匯入的 x1：說明壞了/);

  // 沒有存檔是空的；有卻讀不了（這裡用同名目錄）要報錯
  rmSync(ARCHIVE_FILE);
  const none = await cli(["archive"]);
  assert.deepEqual(none, { code: 0, out: "", err: "" });
  mkdirSync(ARCHIVE_FILE);
  for (const cmd of [["archive"], ["search", "x"]]) {
    const r = await cli(cmd);
    assert.equal(r.code, 1);
    assert.match(r.out + r.err, /存檔讀不了/);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log("ok");
