// 社群清單與翻頁的自我檢查：npx tsx square.test.ts（不碰 LINE）
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
process.env.ENIL_STATE_DIR = mkdtempSync(join(tmpdir(), "enil-square-"));

import assert from "node:assert";
import type { Msg } from "./line.js";
import type { SquareMark } from "./line.js";
const { squareChats, squarePage } = await import("./square.js");
const { markSquare } = await import("./line.js");

const msg = (id: string, chat: string, time: number, x: Partial<Msg> = {}) =>
  ({ id, chat, from: "pAAAAAAAAAA", fromName: "小明", text: id, time, contentType: "NONE", decryptFailed: false, hasMedia: false, ...x }) as Msg;
const lines = (...ms: Msg[]) => ms.map((m) => JSON.stringify(m));
const ids = (ms: Msg[]) => ms.map((m) => m.id);

// 清單：只有 m 開頭；名字用最後記的；LINE 給的優先，沒給就留存檔的；都沒有就用代號末四碼；沒訊息的在最後。
{
  const saved = lines(
    msg("1", "m1111", 10, { chatName: "舊名" }), msg("2", "m1111", 30, { chatName: "新名" }), msg("3", "m1111", 40),
    msg("4", "m2222", 50), msg("5", "c3333", 99), msg("6", "m4444", 20, { chatName: "舊的" }),
  );
  const got = squareChats(saved, [
    { mid: "m1111", name: "" }, { mid: "m4444", name: "改過名", squareMid: "s1", squareName: "社群" }, { mid: "m5555", name: "安靜" }, { mid: "s9", name: "不是聊天室" },
  ]).map(({ last, ...c }) => ({ ...c, last: last?.id }));
  assert.deepEqual(got, [
    { mid: "m2222", type: "SQUARE", name: "社群聊天室 2222", last: "4" },
    { mid: "m1111", type: "SQUARE", name: "新名", last: "3" },
    { mid: "m4444", type: "SQUARE", name: "改過名", squareMid: "s1", squareName: "社群", last: "6" },
    { mid: "m5555", type: "SQUARE", name: "安靜", last: undefined },
  ]);
}

// 翻頁：一路往前翻到底，跟整份一樣，不重複不漏。同一毫秒的、跟 LINE 補來的重疊的都算。
{
  const saved = lines(...[9, 10, 11, 12, 13].map((i) => msg(String(i), "m1", i < 12 ? 100 : 200)), msg("99", "m2", 100));
  const recent = [...Array.from({ length: 8 }, (_, i) => msg(String(i + 1), "m1", i + 1, { fromName: "pAAAAAAA" })), msg("9", "m1", 100, { text: "LINE 版" })];
  const all: Msg[] = [];
  for (let before: string | undefined; ;) {
    const page = squarePage(saved, recent, "m1", 3, before, (id) => id !== "13");
    if (!page.length) break;
    all.unshift(...page);
    before = page[0].id;
  }
  assert.deepEqual(ids(all), Array.from({ length: 13 }, (_, i) => String(i + 1)));
  assert.equal(all[8].text, "9", "存檔有的用存檔的");
  assert.equal(all[0].fromName, "小明", "補來的用存檔裡的名字");
  assert.deepEqual(all.filter((m) => "archived" in m).map((m) => m.id), ["13"]);
  assert.deepEqual(squarePage(saved, recent, "m1", 3, "沒這則", () => true), []);
}

// 記位置：不論每次來幾個，都留得住最近 1700 個事件以上，也不會多到 20 頁讀不完。
for (const step of [100, 1, 37, 99]) {
  const marks: SquareMark[] = [];
  for (let at = 0; at < 6000; at += step) {
    markSquare(marks, at ? String(at) : undefined, step);
    const behind = at + step - Number(marks[0].sync ?? 0);
    assert.ok(behind <= 1900, `${step} ${behind}`);
    assert.ok(behind >= Math.min(at + step, 1700), `${step} ${behind}`);
  }
}

console.log("square ok");
