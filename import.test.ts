// 匯入、合併、撤回的自我檢查：npx tsx import.test.ts
//
// 不碰 LINE，對話都是編的。一則訊息只看得到時間到分鐘，所以守的是則數：不多、不少。
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const dir = mkdtempSync(join(tmpdir(), "enil-import-"));
process.env.ENIL_STATE_DIR = dir;

import assert from "node:assert";
import type { Msg } from "./line.js";
const { appendArchive, archiveLines, cleanBatches, readArchive } = await import("./archive.js");
const { historyPage } = await import("./import-merge.js");
const I = await import("./imports.js");
const { searchArchive } = await import("./search.js");

const U = "u" + "1".repeat(32), G = "c" + "2".repeat(32), ME = "u" + "0".repeat(32), AMY = "u" + "3".repeat(32);
const chats = [
  { mid: U, name: "小明", type: "USER" }, { mid: G, name: "與神同行", type: "GROUP" },
  { mid: "c" + "4".repeat(32), name: "同名群", type: "GROUP" }, { mid: "c" + "5".repeat(32), name: "同名群", type: "GROUP" },
];
const members = [{ mid: AMY, name: "Amy" }, { mid: "u" + "6".repeat(32), name: "雙胞胎" }, { mid: "u" + "7".repeat(32), name: "雙胞胎" }];
const line = {
  me: { mid: ME, displayName: "我自己" },
  chats: async () => chats.map((c) => ({ ...c, lastTime: 1, unread: 0 })),
  squareChats: () => [],
  members: async () => members,
  nameOf: async (mid: string) => chats.find((c) => c.mid === mid)?.name ?? mid.slice(0, 10),
} as any;

/** 5/1 那天的某個時間，照這台電腦的時區，跟匯入時一樣。 */
const at = (h: number, min: number, s = 0) => new Date(2026, 4, 1, h, min, s).getTime();
let seq = 1000;
const real = (chat: string, from: string, time: number, text: string, x: Partial<Msg> = {}) => {
  const m = { id: String(++seq), chat, from, fromName: from === ME ? "我自己" : "小明", text, time, contentType: "NONE", decryptFailed: false, hasMedia: false, ...x } as Msg;
  appendArchive(m);
  return m;
};
const txt = (head: string, ...rows: string[]) => `\ufeff[LINE] ${head}\r\n儲存日期：2026/05/09 12:00\r\n\r\n2026/05/01（五）\r\n${rows.join("\r\n")}\r\n`;
const one = (...rows: string[]) => txt("與小明的聊天記錄", ...rows);
let files = 0;
const file = (s: string) => { const f = join(dir, `聊天${++files}.txt`); writeFileSync(f, s); return f; };
const all = (chat = U) => [...I.withImports(readArchive())].filter((m) => m.chat === chat).sort((a, b) => a.time - b.time);
const texts = (chat?: string) => all(chat).map((m) => m.text);
const importFile = (s: string, x: object = {}) => I.runImport(line, { path: file(s), ...x });
/** 狀態目錄裡有哪些檔，內容是什麼。 */
const disk = (d = dir): string[] => readdirSync(d, { withFileTypes: true }).flatMap((f) => f.isDirectory() ? disk(join(d, f.name)) : [`${f.name} ${readFileSync(join(d, f.name), "utf8")}`]);
/** 清空，重新開始。 */
async function fresh() {
  for (const { id, removed } of I.listImports()) { if (!removed) await I.moveImport(id, true); await I.deleteImport(id); }
  rmSync(join(dir, "archive.jsonl"), { force: true });
}

try {
  // 同一分鐘連發三則一樣的，存檔已有一則；預覽什麼都沒寫，數字是對的
  {
    real(U, U, at(9, 0, 30), "好");
    const more = Array.from({ length: 22 }, (_, i) => `11:${10 + i}\t小明\t第${i}則`);
    const f = file(one("09:00\t小明\t好", "09:00\t小明\t好", "09:00\t小明\t好", "09:01\t我自己\t嗯", ...more).replace("\r\n\r\n", "\r\n看不懂的一行\r\n\r\n"));
    const before = disk();
    const p = await I.previewImport(line, { path: f });
    assert.deepEqual(disk(), before, "預覽不寫檔");
    assert.deepEqual([p.total, p.duplicates, p.added, p.unknown, p.from, p.to], [26, 1, 25, [{ line: 3, text: "看不懂的一行" }], at(9, 0), at(11, 31)]);
    assert.deepEqual([p.chat?.mid, p.me, p.questions], [U, "我自己", {}]);
    const r = await I.runImport(line, { path: f });
    assert.equal(texts().filter((t) => t === "好").length, 3);
    const got = all();
    assert.deepEqual(got.slice(0, 4).map((m) => [m.text, Boolean(m.imported)]), [["好", true], ["好", true], ["好", false], ["嗯", true]]);
    assert.ok(new Set(got.map((m) => m.time)).size === got.length, "同一分鐘的也分得出先後");
    assert.deepEqual([got[3].from, got[0].from, got[3].timePrecision, got[3].imported], [ME, U, "minute", r.id]);

    // 同一個檔再來一次：預設不做事，硬要匯入也不會多
    await assert.rejects(I.runImport(line, { path: f }), /匯入過/);
    await I.runImport(line, { path: f, again: true });
    assert.deepEqual(all().map((m) => m.text), got.map((m) => m.text));
    // 搜尋找得到而且標明；真的訊息之後補抓到，匯入的那份讓位
    const found = searchArchive(I.withImports(readArchive()), "嗯");
    assert.deepEqual(found.messages.map((m) => m.imported), [r.id]);
    const late = real(U, ME, at(9, 1, 20), "嗯");
    assert.deepEqual(all().filter((m) => m.text === "嗯").map((m) => m.id), [late.id]);
    await fresh();
  }

  // 先匯入前半再匯入全部；手機版和電腦版寫法不同：不多也不少
  {
    const rows = ["09:00\t小明\t早", "09:00\t我自己\t[照片]", "09:01\t小明\t[貼圖]", "09:02\t小明\t☎ 通話時間 3:12", "09:02\t小明\t\"兩行\r\n訊息\"", "09:03\t我自己\t早"];
    await importFile(one(...rows.slice(0, 3)));
    await importFile(one(...rows));
    const whole = ["早", "[照片]", "[貼圖]", "☎ 通話時間 3:12", "兩行\n訊息", "早"];
    assert.deepEqual(texts(), whole);
    const pc = await importFile("[LINE] Chat history with 小明\r\nSaved on: 5/9/2026\r\n\r\nFri, 05/01/2026\r\n"
      + ["09:00\t小明\t早", "09:00\t我自己\t[Photo]", "09:01\t小明\t[Sticker]", "09:02\t小明\t☎ Call time 03:12", "09:02\t小明\t兩行\r\n訊息", "09:03\t我自己\t早"].join("\r\n"), { chat: U });
    assert.deepEqual([pc.total, pc.added], [6, 0]);
    assert.deepEqual(texts(), whole);

    // LINE 的照片、貼圖、通話也對得上；編輯過的用新舊兩版比
    real(U, ME, at(9, 0, 40), "", { contentType: "IMAGE" });
    real(U, U, at(9, 1, 5), "", { contentType: "STICKER" });
    real(U, U, at(9, 2, 5), "", { contentType: "CALL", duration: 192_400 });
    const old = real(U, U, at(9, 0, 10), "早");
    appendArchive({ ...old, text: "早安", time: at(12, 0) });
    assert.deepEqual(all().map((m) => [m.text, Boolean(m.imported)]), [["早安", false], ["", false], ["", false], ["", false], ["兩行\n訊息", true], ["早", true]]);
    await fresh();
  }

  // 兩批重疊：撤回第一批，重疊的還在；存檔一個位元組都沒變；放得回來；重開後一樣
  {
    real(U, U, at(8, 0), "存檔的");
    const archive = readFileSync(join(dir, "archive.jsonl"));
    const a = await importFile(one("09:00\t小明\t甲", "09:01\t小明\t乙"));
    const b = await importFile(one("09:01\t小明\t乙", "09:02\t小明\t丙"));
    assert.deepEqual([b.duplicates, b.added], [1, 1]);
    const both = ["存檔的", "甲", "乙", "丙"];
    assert.deepEqual(texts(), both);
    await I.moveImport(a.id, true);
    assert.deepEqual(texts(), ["存檔的", "乙", "丙"]);
    assert.throws(() => readFileSync(join(dir, "imports", `${a.id}.jsonl`)));
    await assert.rejects(I.moveImport(a.id, true), /已經撤回/);
    await assert.rejects(I.deleteImport(b.id), /還沒撤回/, "沒撤回的不能直接刪");
    await assert.rejects(I.deleteImport("../archive"), /沒有這次匯入/);
    await I.moveImport(a.id, false);
    assert.deepEqual(texts(), both);
    assert.deepEqual(readFileSync(join(dir, "archive.jsonl")), archive);
    assert.deepEqual(I.listImports().map((x) => x.id), [b.id, a.id]);
    // 另一次啟動讀到的也一樣
    const again = await import("./imports.js?again" as string) as typeof I;
    assert.deepEqual([...again.withImports(readArchive())].map((m) => m.text).sort(), [...both].sort());
    await fresh();
  }

  // 寫到一半斷電：留下的暫存檔不算數，啟動時清掉；檔案被截斷要講出來
  {
    mkdirSync(join(dir, "imports"), { recursive: true });
    const tmp = join(dir, "imports", "abc.jsonl.tmp");
    writeFileSync(tmp, "{半");
    const half = await import("./imports.js?half" as string) as typeof I;
    assert.deepEqual(half.listImports(), []);
    cleanBatches();
    assert.ok(!existsSync(tmp));
    const a = await importFile(one("09:00\t小明\t甲", "09:01\t小明\t乙"));
    const f = join(dir, "imports", `${a.id}.jsonl`);
    writeFileSync(f, readFileSync(f, "utf8").split("\n").slice(0, 2).join("\n") + "\n");
    const cut = await import("./imports.js?cut" as string) as typeof I;
    assert.match(cut.listImports()[0].error!, /應該有 2 則，只有 1 則/);
    assert.throws(() => [...cut.withImports([])], /讀不了/);
    assert.equal(cut.importedView(U), undefined);
    await cut.moveImport(a.id, true); // 壞掉的也撤得掉，搜尋就恢復
    assert.deepEqual([...cut.withImports([])], []);
    await cut.moveImport(a.id, false);
    await fresh();
  }

  // 往前翻：同一分鐘很多則也翻得完，不重複不漏；LINE 當下給的也一起比
  {
    const many = Array.from({ length: 70 }, (_, i) => `09:00\t小明\t${i % 5 ? `第${i}則` : "好"}`);
    await importFile(one("08:00\t小明\t最早", ...many, "09:30\t我自己\t最後"));
    const v = () => I.importedView(U)!.sync(archiveLines());
    const got: Msg[] = [];
    for (let before: string | undefined, n = 0; ; n++) {
      const page = historyPage(v().list(), [], 10, before);
      const older = page.filter((m) => m.id !== before);
      if (!older.length) break;
      assert.ok(n < 20, "翻頁卡住");
      assert.ok(older.every((m) => (m as { archived?: boolean }).archived && m.imported));
      got.unshift(...older);
      before = older[0].id;
    }
    assert.deepEqual(got.map((m) => m.text), ["最早", ...many.map((l) => l.split("\t")[2]), "最後"]);
    const given = { ...real(G, ME, at(9, 30, 10), "最後"), chat: U }; // 沒進這個聊天室的存檔
    v().serve([given]);
    const page = historyPage(v().list(), [given], 3);
    assert.deepEqual(page.map((m) => m.id).slice(-1), [given.id]);
    assert.equal(page.filter((m) => m.text === "最後").length, 1, "交界處不重複");
    await fresh();
  }

  // 群組：名字完全相同、成員對得上才先選好；誰是你一定要確認；同名的不猜
  {
    const s = txt("與神同行的聊天記錄", "09:00\tAmy\t哈囉", "09:00\t我自己\t嗨", "09:01\t雙胞胎\t在", "09:02\t退出的人\t掰", "09:03\tconstructor\t怪名字", "09:04\t\tAmy已收回訊息");
    const p = await I.previewImport(line, { path: file(s) });
    assert.deepEqual([p.chat?.mid, p.me, p.suggestedMe, p.questions], [G, undefined, "我自己", { me: true }]);
    assert.deepEqual(p.warnings, [{ type: "same-name", name: "雙胞胎" }]);
    await assert.rejects(importFile(s), /還有問題.*me/);
    await assert.rejects(importFile(s, { me: "沒這個人" }), /檔案裡沒有這個人/);
    const r = await importFile(s, { me: "我自己", people: { 退出的人: AMY } });
    assert.deepEqual(all(G).map((m) => m.from), [AMY, ME, "imp-雙胞胎", AMY, "imp-constructor", ""]);
    // 改對應：不用重新匯入。存檔沒動
    await I.editImport(line, { import: r.id, me: "Amy", people: { 退出的人: "" } });
    assert.deepEqual(all(G).map((m) => m.from).slice(0, 4), [ME, "imp-我自己", "imp-雙胞胎", "imp-退出的人"]);
    await I.editImport(line, { import: r.id, separate: true });
    assert.deepEqual([all(G).length, I.importedChats().map((c) => [c.mid, c.name, c.readOnly])], [0, [[`imported-${r.id}`, "神同行", true]]]);
    assert.equal(all(`imported-${r.id}`).length, 6);
    await I.editImport(line, { import: r.id, chat: G });
    assert.deepEqual([all(G).length, I.importedChats()], [6, []]);
    assert.ok(!("archived" in all(G)[0]));

    for (const name of ["同名群", "沒這個群"]) {
      const q = await I.previewImport(line, { path: file(txt(`${name}的聊天記錄`, "09:00\tAmy\t哈囉")) });
      assert.deepEqual([q.chat, q.questions, q.candidates?.length], [undefined, { chat: true }, name === "同名群" ? 2 : 0]);
    }
    const sep = await importFile(txt("與離開的人的聊天記錄", "09:00\t離開的人\t哈囉", "09:01\t我自己\t嗨"), { separate: true });
    assert.deepEqual([sep.me, all(`imported-${sep.id}`).map((m) => [m.from, m.chatName])], ["我自己", [["imp-離開的人", "離開的人"], [ME, "離開的人"]]]);
    await fresh();
  }

  // 空格分隔版要先知道有誰；月日順序、時差要問；不像匯出檔的、讀不懂太多的不收
  {
    const s = "2026.05.01 Friday\r\n09:00 小明 早\r\n09:01 我自己 早\r\n09:02 新朋友 嗨\r\n";
    assert.deepEqual((await I.previewImport(line, { path: file(s), chat: U })).questions, { names: [{ name: "新朋友", count: 1 }] });
    await importFile(s, { chat: U, names: ["新朋友"], me: "我自己" });
    assert.deepEqual(all().map((m) => [m.fromName, m.text]), [["小明", "早"], ["我自己", "早"], ["新朋友", "嗨"]]);
    await fresh();

    assert.deepEqual((await I.previewImport(line, { path: file(one("09:00\t小明\t早").replace("2026/05/01（五）", "Sun, 02/01/2026")) })).refused, undefined);
    assert.match((await I.previewImport(line, { path: file("隨便一個檔\r\n內容") })).refused!, /不像/);
    await assert.rejects(importFile(one("09:00\t小明\t早").replace("2026/05/01（五）", "09:00\t小明\t早\r\n09:00\t小明\t早\r\n2026/05/01（五）")), /超過 5%/);

    for (let i = 0; i < 4; i++) real(U, U, at(9, i, 7), `第${i}句話`);
    const off = one(...[0, 1, 2, 3].map((i) => `10:0${i}\t小明\t第${i}句話`));
    const p = await I.previewImport(line, { path: file(off) });
    assert.deepEqual([p.warnings, p.duplicates], [[{ type: "hours-off", hours: -1 }], 0]);
    assert.equal((await I.previewImport(line, { path: file(off), shiftHours: -1 })).duplicates, 4);
  }
  console.log("import ok");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
