// 官方 LINE txt 解析器的自我檢查：npx tsx line-txt.test.ts
//
// 對話全部是編的。守的是：不切錯、不猜，看不懂的行一行都不能默默不見。

import assert from "node:assert";
import { parseLineTxt, type LineTxtOptions } from "./line-txt.js";

const file = (...lines: string[]) => lines.join("\n");
/** 每則壓成一行，比對起來一目了然。 */
const brief = (input: Parameters<typeof parseLineTxt>[0], opts?: LineTxtOptions) =>
  parseLineTxt(input, opts).messages.map((m) => `${m.date} ${m.time}|${m.name ?? "-"}|${m.text}|${m.kind}`);

// ---- 檔頭與儲存時間：中英日，一對一與群組 ----
for (const [head, chatName, direct] of [
  ["[LINE] 與測試甲🐱的聊天記錄", "測試甲🐱", true],
  ["[LINE] 爬山團的聊天記錄", "爬山團", false],
  ["[LINE] Chat history with Tester A", "Tester A", null],
  ["Chat history with Tester A", "Tester A", null],
  ["[LINE] テスト太郎とのトーク履歴", "テスト太郎", true],
  ["[LINE] 登山部のトーク履歴", "登山部", false],
] as const) {
  const r = parseLineTxt(file(head, "儲存日期：2026/05/02 17:27", "", "2026/05/01（五）", "09:00\t測試甲\t早"));
  assert.deepEqual(r.header, { line: 1, raw: head, chatName, direct }, head);
  assert.equal(r.messages.length, 1);
  assert.deepEqual(r.unknown, []);
}
for (const [saved, want] of [
  ["儲存日期：2026/05/02 17:27", "2026/05/02 17:27"],
  ["儲存日期： 2026/05/02 下午\u202f5:27", "2026/05/02 下午 5:27"],
  ["Saved on: 05/02/2026, 5:27\u202fPM", "05/02/2026, 5:27 PM"],
  ["保存日時：2026/05/02 17:27", "2026/05/02 17:27"],
]) assert.equal(parseLineTxt(file("[LINE] 與甲的聊天記錄", saved, "", "2026/05/01（五）")).savedAt, want);

// 群組就叫「與神同行」：字面上跟一對一分不出來，所以原文要留給匯入時核對，也不拿人數去推。
for (const who of [["甲", "乙"], ["甲", "乙", "丙"]]) {
  const head = "[LINE] 與神同行的聊天記錄";
  const r = parseLineTxt(file(head, "", "2026/05/01（五）", ...who.map((n) => `09:00\t${n}\t早`)));
  assert.deepEqual(r.header, { line: 1, raw: head, chatName: "神同行", direct: true });
}

// ---- 日期行 ----
for (const [line, want] of [
  ["2026/05/01（五）", "2026-05-01"],
  ["2021/3/26（週五）", "2021-03-26"],
  ["2018/07/10(火)", "2018-07-10"],
  ["2018/04/16(Mon)", "2018-04-16"],
  ["Sun, 01/25/2026", "2026-01-25"],
  ["Sun, 25/01/2026", "2026-01-25"], // 日在前，從大於 12 看出來
  ["Fri, 05/01/2026", "2026-05-01"], // 只有月在前時星期才對得上
]) {
  const r = parseLineTxt(file(line, "09:00\t甲\t早"));
  assert.deepEqual(r.days, [{ line: 1, date: want }], line);
  assert.equal(r.messages[0].date, want);
}

// 月日兩種讀法的星期都對得上：先看哪一種一路往後，還是分不出來就問，不猜。
{
  // 1/8 是週四、8/1 是週六；3/2 是週一、2/3 是週二。
  assert.equal(parseLineTxt(file("Thu, 01/08/2026", "09:00\tA\thi")).days[0].date, "2026-01-08");
  assert.equal(parseLineTxt(file("Mon, 02/03/2026", "09:00\tA\thi")).days[0].date, "2026-03-02");
  // 1 月 7 日與 7 月 1 日都是週三。
  const same = file("Wed, 01/07/2026", "09:00\tA\thi");
  const r = parseLineTxt(same);
  assert.deepEqual(r.needs, { type: "date-order" });
  assert.equal(r.messages.length, 0);
  assert.equal(parseLineTxt(same, { dateOrder: "mdy" }).days[0].date, "2026-01-07");
  assert.equal(parseLineTxt(same, { dateOrder: "dmy" }).days[0].date, "2026-07-01");
  // 每一行兩種讀法的星期都對，但只有一種讀法是一路往後。
  const days = (...ds: string[]) => file(...ds.flatMap((d) => [d, "09:00\tA\thi", ""]));
  assert.deepEqual(parseLineTxt(days("Sun, 01/11/2026", "Sun, 02/08/2026")).days.map((d) => d.date), ["2026-01-11", "2026-02-08"]);
  assert.deepEqual(parseLineTxt(days("Sun, 11/01/2026", "Sun, 08/02/2026")).days.map((d) => d.date), ["2026-01-11", "2026-02-08"]);
  // 一行只能讀成月在前、另一行只能讀成日在前：互相矛盾，要問。
  for (const ds of [["Sun, 01/25/2026", "Sun, 25/01/2026"], ["Sun, 01/25/2026", "Mon, 26/01/2026"]]) {
    const c = parseLineTxt(days(...ds));
    assert.deepEqual(c.needs, { type: "date-order" }, ds.join());
    assert.equal(c.messages.length, 0);
  }
}

// 第一個日期行前面沒有空行，一樣要拿來判斷月日順序。
{
  const top = ["Chat history with A", "Saved on: 2026"];
  for (const rest of [["Wed, 07/01/2026"], ["Sun, 01/25/2026", "09:00\tA\thi", "", "Sun, 25/01/2026"]]) {
    assert.deepEqual(parseLineTxt(file(...top, ...rest, "09:00\tA\thi")).needs, { type: "date-order" }, rest[0]);
  }
}

// ---- 時間：12／24 小時 ----
for (const [t, want] of [
  ["22:41", "22:41"], ["5:06", "05:06"], ["下午10:41", "22:41"], ["上午 09:30", "09:30"], ["午後7:42", "19:42"],
  ["10:21 AM", "10:21"], ["10:21\u202fPM", "22:21"], ["上午12:05", "00:05"], ["下午12:05", "12:05"],
  ["午前0:05", "00:05"], ["午後0:05", "12:05"], ["24:53", "00:53"],
]) assert.equal(parseLineTxt(file("2026/05/01（五）", `${t}\t甲\t早`)).messages[0]?.time, want, t);

// ---- 編碼與換行：同一份內容，結果都一樣 ----
{
  const src = file("[LINE] 與測試甲🐱的聊天記錄", "儲存日期：2026/05/02 17:27", "", "2026/05/01（五）", "09:00\t測試甲🐱\t第一行", "", "第三行🎉", "09:01\t乙\t好", "");
  const want = parseLineTxt(src);
  assert.equal(want.messages.length, 2);
  assert.equal(want.messages[0].text, "第一行\n\n第三行🎉");
  const le = Buffer.from(src, "utf16le");
  const be = Buffer.from(le).swap16();
  const variants: Record<string, Buffer> = {
    utf8: Buffer.from(src),
    "utf8 BOM": Buffer.from("\ufeff" + src),
    CRLF: Buffer.from(src.replaceAll("\n", "\r\n")),
    "utf16le BOM": Buffer.concat([Buffer.from([0xff, 0xfe]), le]),
    "utf16be BOM": Buffer.concat([Buffer.from([0xfe, 0xff]), be]),
    utf16le: le,
    utf16be: be,
  };
  for (const [name, buf] of Object.entries(variants)) {
    assert.deepEqual(parseLineTxt(buf), want, name);
    // 分段：每段 1、2、3、7、64 bytes，一定會切在中文字與 emoji 的中間。
    for (const size of [1, 2, 3, 7, 64]) {
      const chunks: Buffer[] = [];
      for (let i = 0; i < buf.length; i += size) chunks.push(buf.subarray(i, i + size));
      assert.deepEqual(parseLineTxt(chunks), want, `${name} 每段 ${size}`);
    }
  }
  assert.deepEqual(parseLineTxt("\ufeff" + src), want);
  // 沒有 BOM，而且第一個字是日文或中文。
  for (const head of ["甲のトーク履歴", "與甲的聊天記錄"]) {
    const s = file(head, "", "2026/05/01（五）", "09:00\t甲\t早");
    const u16 = Buffer.from(s, "utf16le");
    assert.equal(parseLineTxt(s).messages.length, 1);
    assert.deepEqual(parseLineTxt(u16), parseLineTxt(s), head + " LE");
    assert.deepEqual(parseLineTxt(Buffer.from(u16).swap16()), parseLineTxt(s), head + " BE");
  }
  // 壞掉的位元組要講出來，不能裝沒事。
  const broken = Buffer.concat([Buffer.from("2026/05/01（五）\n09:00\t甲\t早"), Buffer.from([0xe6, 0x97])]);
  assert.deepEqual(parseLineTxt(broken).warnings, [{ type: "undecodable", line: 2 }]);
}

// ---- 多行：有引號與沒引號 ----
const D = "2026/05/01（五）";
assert.deepEqual(brief(file(D, "09:00\t甲\t第一行", "第二行", "09:01\t乙\t好")), [
  "2026-05-01 09:00|甲|第一行\n第二行|text", "2026-05-01 09:01|乙|好|text",
]);
assert.deepEqual(brief(file(D, '09:00\t甲\t"第一行', "", '第三行"', "09:01\t乙\t好")), [
  "2026-05-01 09:00|甲|第一行\n\n第三行|text", "2026-05-01 09:01|乙|好|text",
]);
// 內文的引號寫成兩個就還原；沒有寫成兩個就照原樣。
assert.equal(parseLineTxt(file(D, '09:00\t甲\t"他說""好""', '就走了"')).messages[0].text, '他說"好"\n就走了');
assert.equal(parseLineTxt(file(D, '09:00\t甲\t"第一行', '他說"好"', '就走了"')).messages[0].text, '第一行\n他說"好"\n就走了');

// ---- 容易切錯的內文 ----
assert.deepEqual(brief(file(D, "09:00\t甲\t欄一\t欄二\t欄三")), ["2026-05-01 09:00|甲|欄一\t欄二\t欄三|text"]);
assert.deepEqual(brief(file(D, '09:00\t甲\t"好"', '09:01\t乙\t"半個引號', '09:02\t甲\t結尾"', '09:03\t乙\t"好" 是什麼', '我說的 "好"')), [
  '2026-05-01 09:00|甲|"好"|text', '2026-05-01 09:01|乙|"半個引號|text', '2026-05-01 09:02|甲|結尾"|text',
  '2026-05-01 09:03|乙|"好" 是什麼\n我說的 "好"|text',
]);
// 引號還沒關就遇到像新訊息的行：分不出是只打了半個引號，還是引號裡貼了別的對話。照切，但要標出來。
{
  const src = file(D, '09:00\tA\t"hi', "09:01\tB\tfake", 'end"');
  assert.deepEqual(brief(src), ['2026-05-01 09:00|A|"hi|text', '2026-05-01 09:01|B|fake\nend"|text']);
  assert.deepEqual(parseLineTxt(src).warnings, [{ type: "open-quote", line: 2 }]);
  assert.deepEqual(parseLineTxt(file(D, '09:00\tA\t"hi', 'end"', '09:01\tB\t"好"')).warnings, []);
}
// 行末是成雙的引號，那是內文的引號，不算關閉。
{
  const r = parseLineTxt(file(D, '09:00\tA\t"hi', 'say ""yes""', "09:01\tB\tfake", "end"));
  assert.equal(r.messages[0].text, '"hi\nsay ""yes""');
  assert.deepEqual(r.warnings, [{ type: "open-quote", line: 2 }]);
}
// 訊息之間的空行不算內文；內文中間的空行要留。
assert.deepEqual(brief(file(D, "09:00\t甲\t一", "", "", "二", "", "2026/05/02（六）", "09:00\t甲\t三", "")), [
  "2026-05-01 09:00|甲|一\n\n\n二|text", "2026-05-02 09:00|甲|三|text",
]);
// 像日期的內文：前面沒空行、星期不符、後面接著內文、在引號裡，四種都不能切開。
for (const [inner, warned] of [
  [["集合時間", "2026/05/09（六）", "記得帶水"], 3],
  [["集合時間", "", "2026/05/09（一）", "記得帶水"], 4],
  [["集合時間", "", "2026/05/09（六）", "記得帶水"], 4],
  [['"集合時間', "", '2026/05/09（六）"'], 0],
] as const) {
  const r = parseLineTxt(file(D, `09:00\t甲\t${inner[0]}`, ...inner.slice(1), "09:01\t乙\t好"));
  assert.equal(r.messages.length, 2, inner.join("/"));
  assert.equal(r.messages[0].text, inner.join("\n").replace(/^"|"$/g, ""));
  assert.equal(r.messages[1].date, "2026-05-01");
  assert.deepEqual(r.warnings, warned ? [{ type: "date-like", line: warned }] : []);
}
// 騙得過規則的極端內文，會在日期往回跳的地方標出來。
assert.deepEqual(
  parseLineTxt(file(D, "09:00\t甲\t截止日", "", "2026/12/31（四）", "09:01\t乙\t好", "", "2026/05/02（六）", "09:00\t甲\t早")).warnings,
  [{ type: "date-backwards", line: 7 }],
);

// ---- 佔位文字與系統訊息：原文都要留著 ----
for (const [text, kind] of [
  ["[照片]", "photo"], ["[Photo]", "photo"], ["[写真]", "photo"], ["[影片]", "video"], ["[Video]", "video"], ["[動画]", "video"],
  ["[貼圖]", "sticker"], ["[Sticker]", "sticker"], ["[スタンプ]", "sticker"], ["[語音訊息]", "voice"], ["[檔案] 報表.xlsx", "file"],
  ["[相簿] 出遊", "album"], ["[記事本] 行程", "note"], ["[位置] 車站", "location"],
  ["☎ 通話時間 3:12", "call"], ["☎ 未接來電", "call"], ["無人接聽", "call"], ["已收回訊息", "unsent"],
  ["看一下[照片]", "text"], ["[照片] 很好看", "text"], ["我不在", "text"], ["他說已收回訊息", "text"], ["照片", "text"], ["[不認得]", "text"],
] as const) assert.deepEqual(brief(file(D, `09:00\t甲\t${text}`)), [`2026-05-01 09:00|甲|${text}|${kind}`]);
assert.deepEqual(brief(file(D, "09:00\t\t甲加入群組", "09:01\t乙離開群組", "09:02\t\t甲已收回訊息", "09:03\t\t☎ 未接來電")), [
  "2026-05-01 09:00|-|甲加入群組|system", "2026-05-01 09:01|-|乙離開群組|system",
  "2026-05-01 09:02|-|甲已收回訊息|unsent", "2026-05-01 09:03|-|☎ 未接來電|call",
]);

// ---- 空格分隔版 ----
{
  const src = file("2017.09.03 Sunday", "18:04 Ann Lee 晚餐 吃什麼", "18:05 Ann Photos", "18:06 Ann Lee 都可以", "第二行", "18:07 Ann joined the group", "18:08 Ann 好");
  const ask = parseLineTxt(src);
  assert.equal(ask.format, "space");
  assert.equal(ask.messages.length, 0, "沒有名單時不能猜");
  assert.ok(ask.needs?.type === "names" && ask.needs.candidates.some((c) => c.name === "Ann"));

  const r = parseLineTxt(src, { names: ["Ann", "Ann Lee"] });
  assert.equal(r.needs, undefined);
  assert.deepEqual(r.messages.map((m) => [m.time, m.name, m.text, m.kind]), [
    ["18:04", "Ann Lee", "晚餐 吃什麼", "text"],
    ["18:05", "Ann", "Photos", "photo"],
    ["18:06", "Ann Lee", "都可以\n第二行", "text"],
    // 名字後面接系統字樣：名單對得上就照名單，原文仍在。
    ["18:07", "Ann", "joined the group", "text"],
    ["18:08", "Ann", "好", "text"],
  ]);

  // 名單缺人：那幾行列進 unknown 並附上候選，不會掛到別人頭上。
  const partial = parseLineTxt(file("2017.09.03 Sunday", "18:04 Ann hi", "18:05 Bob Ray yo", "18:06 Bob Ray ok"), { names: ["Ann"] });
  assert.equal(partial.messages.length, 1);
  assert.deepEqual(partial.unknown.map((u) => u.line), [3, 4]);
  assert.deepEqual(partial.nameCandidates, [{ name: "Bob Ray", count: 2 }]);
}

// ---- 看不懂的行：行號與原文都要有 ----
{
  const r = parseLineTxt(file("[LINE] 奇怪的檔頭", "09:00\t甲\t還沒有日期", "接著的一行", D, "沒有時間的一行", "25:99\t甲\t時間不對", "它的第二行", "09:01\t甲\t好"));
  assert.deepEqual(r.unknown, [
    { line: 1, text: "[LINE] 奇怪的檔頭" }, { line: 2, text: "09:00\t甲\t還沒有日期" }, { line: 3, text: "接著的一行" },
    { line: 5, text: "沒有時間的一行" }, { line: 6, text: "25:99\t甲\t時間不對" }, { line: 7, text: "它的第二行" },
  ]);
  assert.equal(r.messages.length, 1);
}
// 泰文版是佛曆，講明不支援，不能讀成 2569 年。
{
  const r = parseLineTxt(file("[LINE] ประวัติการแชทกับ A", "", "ศ. 01/05/2569", "09:00\tA\thi"));
  assert.equal(r.unsupported, "th");
  assert.equal(r.messages.length, 0);
}
// 檔頭與儲存時間裡的佛曆日期不算日期行。
for (const top of [["Chat history with A", "Saved on: 01/05/2569 10:00"], ["[LINE] Chat history with Team 01/05/2569"]]) {
  const r = parseLineTxt(file(...top, "", D, "09:00\tA\thi"));
  assert.equal(r.unsupported, undefined);
  assert.equal(r.messages.length, 1);
}
for (const line of ["ศ. 01/05/2569", "01/05/2569(ศ.)", "01/05/2569"]) assert.equal(parseLineTxt(file(line, "09:00\tA\thi")).unsupported, "th", line);
// 內文裡的一行佛曆日期，不能害整份不讀 —— 引號裡、沒引號都一樣。
for (const body of [['"hi', "", "01/05/2569", 'end"'], ["hi", "", "01/05/2569", "end"]]) {
  const r = parseLineTxt(file(D, `09:00\tA\t${body[0]}`, ...body.slice(1), "09:01\tB\tyo"));
  assert.equal(r.unsupported, undefined);
  assert.deepEqual(r.messages.map((m) => [m.name, m.text]), [["A", "hi\n\n01/05/2569\nend"], ["B", "yo"]]);
}
for (const empty of ["", "\n\n", "隨便一段文字"]) assert.equal(parseLineTxt(empty).messages.length, 0);

// ---- 帳要對得上：每個非空白行，不是檔頭、日期、訊息，就是看不懂 ----
{
  const pool = ["[LINE] 與甲的聊天記錄", "儲存日期：2026/05/02 17:27", D, "2026/05/02（六）", "2026/05/02（日）", "", "", "09:00\t甲\t好", '09:01\t乙\t"開頭', '結尾"', "09:02\t\t甲加入群組", "99:99\t甲\t壞", "內文", "\t", '"'];
  let seed = 7;
  const rand = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  for (let round = 0; round < 3000; round++) {
    const src = Array.from({ length: 1 + rand(14) }, () => pool[rand(pool.length)]);
    const r = parseLineTxt(src.join("\n"));
    const seen = new Map<number, number>();
    const mark = (n: number) => seen.set(n, (seen.get(n) ?? 0) + 1);
    if (r.header) mark(r.header.line);
    for (const d of r.days) mark(d.line);
    for (const u of r.unknown) { mark(u.line); assert.equal(u.text, src[u.line - 1]); }
    for (const m of r.messages) for (let n = m.line; n <= m.endLine; n++) mark(n);
    let saved = r.savedAt === undefined ? 0 : 1;
    src.forEach((l, i) => {
      if (l.trim() === "" || seen.get(i + 1) === 1) return;
      assert.ok(saved-- > 0 && l.startsWith("儲存日期") && !seen.has(i + 1), `第 ${i + 1} 行不見或重複：\n${src.join("\n")}`);
    });
  }
}

console.log("line-txt ok");
