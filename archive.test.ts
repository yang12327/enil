// 存檔讀寫的自我檢查：npx tsx archive.test.ts
//
// 守的是兩件事：記憶體裡的存檔跟硬碟一致（又不是每次重讀），以及斷電、編輯之後訊息不會不見或變舊。

import fs, { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
// 狀態目錄要在 import paths.js 之前指到暫存目錄，才不會碰到真的存檔。
const dir = mkdtempSync(join(tmpdir(), "enil-archive-"));
process.env.ENIL_STATE_DIR = dir;

import assert from "node:assert";
import type { Msg } from "./line.js";

// 數存檔被整份讀了幾次；failWrite 開著時只寫進前半就丟錯，模擬硬碟滿；
// intruder 是寫入途中別的程式搶先追加的內容。
let reads = 0;
let failWrite = false;
let intruder = "";
const { readFileSync, appendFileSync } = fs;
fs.readFileSync = ((...a: any[]) => {
  if (String(a[0]).endsWith("archive.jsonl")) reads++;
  return (readFileSync as any)(...a);
}) as any;
fs.appendFileSync = ((f: any, data: string, ...rest: any[]) => {
  if (intruder) appendFileSync(ARCHIVE_FILE, intruder);
  if (!failWrite) return (appendFileSync as any)(f, data, ...rest);
  appendFileSync(f, data.slice(0, data.length >> 1));
  throw new Error("ENOSPC");
}) as any;
syncBuiltinESMExports();

const { appendArchive, archiveLines, olderFrom, readArchive, timeIn } = await import("./archive.js");
const { ARCHIVE_FILE } = await import("./paths.js");

const msg = (id: string, time: number, text: string, extra: Partial<Msg> = {}) =>
  ({ id, chat: "c1", from: "u1", fromName: "小明", text, time, contentType: "NONE", ...extra }) as Msg;
const older = (edge = Number.MAX_SAFE_INTEGER, count = 20) =>
  olderFrom(archiveLines(), "c1", edge, count, new Set()).map((m) => m.text);
/** 記憶體裡的跟硬碟上的完全相同（剛追加過，檔尾一定有換行）。 */
const sameAsDisk = () => assert.equal(archiveLines().join("\n") + "\n", readFileSync(ARCHIVE_FILE, "utf8"));

try {
  assert.deepEqual(archiveLines(), []); // 還沒有存檔
  assert.deepEqual(readArchive(), []);
  // 有卻讀不了：搜尋與匯出要知道，history 照舊當成空的
  mkdirSync(ARCHIVE_FILE);
  assert.throws(readArchive, /存檔讀不了/);
  assert.deepEqual(archiveLines(), []);
  rmSync(ARCHIVE_FILE, { recursive: true });
  reads = 0;

  // 第一次讀進來之後，再讀、收新訊息、存編輯都不重讀，而且跟硬碟一致
  appendArchive(msg("1", 100, "早"));
  if (process.platform !== "win32") assert.equal(fs.statSync(ARCHIVE_FILE).mode & 0o777, 0o600);
  assert.deepEqual(older(), ["早"]);
  assert.equal(reads, 1);
  appendArchive(msg("2", 200, "原文\n第二行"));
  appendArchive(msg("3", 300, "晚"));
  appendArchive(msg("2", 999, "編輯後"));
  assert.deepEqual(older(), ["早", "編輯後", "晚"]); // 編輯後的內容，留在原本的位置
  assert.deepEqual(older(250), ["早", "編輯後"]);     // 往前翻頁也看得到
  assert.equal(timeIn(archiveLines(), "2"), 200);
  sameAsDisk();
  assert.equal(reads, 1);

  // 解不開的後來版本不蓋掉解得開的；反過來要換成解得開的
  appendArchive(msg("3", 300, "", { decryptFailed: true }));
  appendArchive(msg("4", 400, "", { decryptFailed: true }));
  appendArchive(msg("4", 400, "解開了"));
  assert.deepEqual(older(), ["早", "編輯後", "晚", "解開了"]);

  // 檔尾是完整但少了換行的一行：前後兩則都讀得到
  appendFileSync(ARCHIVE_FILE, JSON.stringify(msg("5", 500, "少了換行")));
  appendArchive(msg("6", 600, "下一則"));
  assert.deepEqual(older().slice(-2), ["少了換行", "下一則"]);
  sameAsDisk();

  // 檔尾是斷在中文字中間的半行：半行留著，新的從新的一行開始
  appendFileSync(ARCHIVE_FILE, Buffer.from(JSON.stringify(msg("7", 700, "斷電"))).subarray(0, 60));
  assert.deepEqual(older().slice(-1), ["下一則"]); // 先讀過（半行在快取裡）再寫
  appendArchive(msg("8", 800, "重開後"));
  assert.deepEqual(older().slice(-2), ["下一則", "重開後"]);
  sameAsDisk();

  // 寫到一半失敗：丟錯，記憶體不會多一則；下一則照樣存得進去
  failWrite = true;
  assert.throws(() => appendArchive(msg("9", 900, "寫不進去")), /ENOSPC/);
  failWrite = false;
  assert.deepEqual(older().slice(-1), ["重開後"]);
  appendArchive(msg("10", 1000, "空間回來了"));
  assert.deepEqual(older().slice(-2), ["重開後", "空間回來了"]);
  sameAsDisk();

  // 寫入途中別的程式也追加一行：下一次讀取兩行都看得到
  intruder = JSON.stringify(msg("x", 1050, "別人寫的")) + "\n";
  appendArchive(msg("y", 1060, "我寫的"));
  intruder = "";
  assert.deepEqual(older().slice(-2), ["別人寫的", "我寫的"]);
  sameAsDisk();

  // 檔案被人在外面換掉（大小有變）或刪掉：跟著硬碟走
  fs.writeFileSync(ARCHIVE_FILE, JSON.stringify(msg("11", 1100, "換過的檔")) + "\n");
  assert.deepEqual(older(), ["換過的檔"]);
  rmSync(ARCHIVE_FILE);
  assert.deepEqual(older(), []);
  appendArchive(msg("12", 1200, "重新開始"));
  assert.deepEqual(older(), ["重新開始"]);
  sameAsDisk();

  // 刪檔後沒讀過就直接寫等長的新訊息：寫完大小剛好一樣，也不能拿到舊的
  rmSync(ARCHIVE_FILE);
  appendArchive(msg("13", 1300, "一樣長喔"));
  assert.deepEqual(older(), ["一樣長喔"]);
  sameAsDisk();
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log("ok");
