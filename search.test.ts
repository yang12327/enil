// 存檔搜尋與匯出的自我檢查：npx tsx search.test.ts
//
// 第一組資料跟 tui/src/archive.rs 的測試一樣：舊 daemon 時 TUI 自己讀檔，兩邊結果要一致。

import assert from "node:assert";
import { archiveFrom, latest, searchArchive } from "./search.js";

const lines = [
  `{"id":"1","chat":"cA","fromName":"Alice","text":"明天開會\\n記得帶筆電","time":100}`,
  `{"id":"2","chat":"cA","fromName":"Bob","text":"","flexText":"訂單已出貨","altText":"您有新訊息","time":200}`,
  `{"id":"1","chat":"cA","fromName":"Alice","text":"明天開會\\n記得帶筆電","time":100}`,
  `{"id":"3","chat":"cB","fromName":"Alice","text":"","contentType":"IMAGE","time":300}`,
  "壞掉的一行",
  `{"id":"4","chat":"cB","fromName":"Carol","text":"MEETING moved","time":400}`,
];
const ids = (q: string, chat?: string, limit?: number) => searchArchive(latest(lines), q, chat, limit).messages.map((m) => m.id);

assert.deepEqual(ids("meeting"), ["4"]);      // 不分大小寫
assert.deepEqual(ids("開會 筆電"), ["1"]);     // 每個詞都要有，同一則只出現一次
assert.deepEqual(ids("開會 出貨"), []);
assert.deepEqual(ids("alice"), ["1"]);        // 發話者名字也算，圖片不收
assert.deepEqual(ids("新訊息"), []);           // FLEX 找 flexText，不是「您有新訊息」
assert.deepEqual(searchArchive(latest(lines), "  "), { total: 0, searched: 3, messages: [] });
assert.deepEqual(ids("o"), ["4", "2"]);       // 新到舊
assert.deepEqual(ids("o", "cA"), ["2"]);
assert.deepEqual(ids("o", undefined, 1), ["4"]);
assert.equal(searchArchive(latest(lines), "o", undefined, 1).total, 2); // 有上限，總數照給

// 存檔往後加了一行編輯：找得到新版、找不到舊版，位置不變
lines.push(`{"id":"1","chat":"cA","fromName":"Alice","text":"後天開會","time":999}`);
assert.deepEqual(searchArchive(latest(lines), "後天").messages.map((m) => m.time), [100]);
assert.deepEqual(ids("明天"), []);

// 沒有發話者名字的，不能被「undefined」找到
assert.equal(searchArchive(latest([`{"id":"1","chat":"c","text":"x","time":1}`]), "undefined").total, 0);

const many = Array.from({ length: 100 }, (_, i) => JSON.stringify({ id: String(i), chat: "c", fromName: "a", text: "x", time: i }));
const found = searchArchive(latest(many), "x");
assert.deepEqual([found.total, found.messages.length, found.messages[0].id], [100, 80, "99"]);

// 匯出：原樣；since 從第一則不早於它的那行起全給，後到的編輯（時間較舊）也在
assert.deepEqual(archiveFrom(lines), lines);
assert.deepEqual(archiveFrom(lines, "cB"), [lines[3], lines[5]]);
const edit = `{"id":"1","chat":"cA","text":"改","time":100}`;
assert.deepEqual(archiveFrom([...lines, edit], undefined, 400), [...lines.slice(5), edit]);
assert.deepEqual(archiveFrom([...lines, edit], "cA", 400), [lines[6], edit]);
assert.deepEqual(archiveFrom(lines, undefined, 5000), []);

// 斷線後用 --since 重接：重疊的整段照原本順序重送，裡面有比 since 舊的，斷線期間的編輯也在
const row = (id: string, time: number, text = "x") => JSON.stringify({ id, chat: "c", fromName: "a", text, time });
const before = [row("a", 100), row("b", 300), row("c", 400), row("a", 100, "編輯"), row("d", 110)];
const after = [row("c", 400, "編輯"), row("e", 120), row("f", 500)]; // 斷線期間寫進去的
assert.deepEqual(archiveFrom([...before, ...after], undefined, 400), [...before.slice(2), ...after]); // 收過最大的時間
assert.deepEqual(archiveFrom([...before, ...after], undefined, 110), [...before.slice(1), ...after]); // 最後收到那則的時間

// 有加密的行：丟錯講清楚，重問一次也一樣，不能變成「找不到」
const mixed = [...lines, "enil1.abcd1234.xxxx"];
for (const run of [() => searchArchive(latest(mixed), "meeting"), () => searchArchive(latest(mixed), "meeting"), () => archiveFrom(mixed)]) {
  assert.throws(run, /已加密/);
}

console.log("ok");
