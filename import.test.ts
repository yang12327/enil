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
const G2 = chats[2].mid, AMY2 = "u" + "9".repeat(32);
const members = [{ mid: AMY, name: "Amy" }, { mid: "u" + "6".repeat(32), name: "雙胞胎" }, { mid: "u" + "7".repeat(32), name: "雙胞胎" }];
const square = "m" + "8".repeat(32), P1 = "p" + "1".repeat(32), P2 = "p" + "2".repeat(32);
/** 查成員時先停在這裡，用來模擬 LINE 很慢。 */
let hold: Promise<void> = Promise.resolve();
/** 問了 LINE 什麼。 */
const asked: string[] = [];
const list = async () => { asked.push("list"); return chats.map((c) => ({ ...c, lastTime: 1, unread: 0 })); };
const line = {
  me: { mid: ME, displayName: "我自己" },
  chats: list, chatList: list,
  squareChats: () => [],
  members: async (mid: string) => { asked.push("members"); await hold; return mid === G2 ? [{ mid: AMY2, name: "Amy" }] : members; },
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
    assert.deepEqual([[...cut.withImports([])], cut.missingImports(U).length], [[], 1]);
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
    await assert.rejects(importFile(s, { me: "沒這個人" }), /me 給的名字不在檔案裡/);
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

  // 收回通知：不同人的、不同結果的通話各算各的；同一人的、不同寫法的算同一則
  {
    const g = (...rows: string[]) => importFile(txt("與神同行的聊天記錄", ...rows), { chat: G, me: "" });
    await g("09:00\t\tAmy已收回訊息", "09:01\tAmy\t未接來電", "09:02\tAmy\t您已取消通話");
    await g("09:00\t\tBob unsent a message.", "09:01\tAmy\t無人接聽", "09:02\tAmy\t☎ Canceled call");
    await g("09:00\t\tAmy unsent a message", "09:01\tAmy\t☎ Missed call", "09:03\t\tAmy加入群組", "09:03\tBob\tAmy加入群組");
    await g("09:00\tAmy\t您已收回訊息");
    assert.deepEqual(texts(G).sort(), ["Amy已收回訊息", "Bob unsent a message.", "未接來電", "無人接聽", "您已取消通話", "Amy加入群組", "Amy加入群組"].sort());
    await fresh();
  }

  // 取消對應之後一直有效；換聊天室時，手動指定的人在新聊天室才留著，其他重新對
  {
    const s = txt("與神同行的聊天記錄", "09:00\tAmy\t哈囉", "09:00\t我自己\t嗨", "09:01\t小華\t在", "09:02\t老王\t掰");
    const r = await importFile(s, { chat: G, me: "我自己", people: { 小華: AMY2, 老王: AMY } });
    const who = () => Object.fromEntries(all().concat(all(G), all(G2), all(`imported-${r.id}`)).map((m) => [m.fromName, m.from]));
    assert.deepEqual(who(), { Amy: AMY, 我自己: ME, 小華: AMY2, 老王: AMY });
    const move = { import: r.id, chat: G2 };
    const before = disk();
    const p: any = await I.editImport(line, { ...move, preview: true } as any);
    assert.deepEqual(disk(), before, "預覽不寫檔");
    assert.deepEqual(p.confirm, [{ name: "老王", was: AMY }]);
    await I.editImport(line, move);
    assert.deepEqual(who(), { Amy: AMY2, 我自己: ME, 小華: AMY2, 老王: "imp-老王" });
    await I.editImport(line, { import: r.id, people: { Amy: "" } });
    await I.editImport(line, { import: r.id, me: "小華" });
    assert.deepEqual(who(), { Amy: "imp-Amy", 我自己: "imp-我自己", 小華: ME, 老王: "imp-老王" }, "後來指定的為準");
    await I.editImport(line, { import: r.id, me: "Amy" });
    assert.deepEqual(who(), { Amy: ME, 我自己: "imp-我自己", 小華: "imp-小華", 老王: "imp-老王" }, "取消過，後來又說是自己");
    await I.editImport(line, { import: r.id, me: "我自己", people: { Amy: "" } });
    await I.editImport(line, { import: r.id, separate: true });
    await I.editImport(line, { import: r.id, chat: G });
    assert.equal(who().Amy, "imp-Amy", "取消過的不會自己接回去");
    await fresh();

    // 已經退群的人，存檔裡還有他的訊息，也要列出來確認
    real(G2, AMY, at(8, 0), "以前的", { fromName: "以前的名字" });
    real(square, P1, at(8, 0), "社群的", { fromName: "別人" });
    const left = await importFile(txt("與神同行的聊天記錄", "09:00\tAmy\t哈囉"), { chat: G, me: "", people: { Amy: AMY } });
    const moved: any = await I.editImport(line, { import: left.id, chat: G2, preview: true });
    assert.deepEqual([moved.confirm, moved.people], [[{ name: "Amy", was: AMY }], { Amy: AMY2 }]);
    // 社群查不到現在有誰，一律要確認
    await I.editImport(line, { import: left.id, people: { Amy: P1 } });
    const sq: any = await I.editImport(line, { import: left.id, chat: square, preview: true });
    assert.deepEqual([sq.confirm, sq.people], [[{ name: "Amy", was: P1 }], {}]);
    await fresh();

    // 社群：同名的不能當成自己，有指定就照指定
    for (const from of [P1, P2]) real(square, from, at(8, 0), "舊的", { fromName: "我自己" });
    const q = await importFile(txt("社群的聊天記錄", "09:00\t我自己\t嗨"), { chat: square, me: "我自己" });
    assert.ok(q.warnings.some((x) => x.type === "same-name"));
    assert.equal(all(square).at(-1)!.from, "imp-我自己");
    await I.editImport(line, { import: q.id, people: { 我自己: P2 } });
    assert.equal(all(square).at(-1)!.from, P2);
    await fresh();
  }

  // 壞掉的一批只影響它自己的聊天室；原因不帶內容、人名、路徑
  {
    real(U, U, at(8, 0), "存檔的");
    const bad = await importFile(one("09:00\t小明\t秘密一", "09:01\t小明\t秘密二"));
    const good = await importFile(txt("與神同行的聊天記錄", "09:00\tAmy\t好的"), { me: "" });
    const f = join(dir, "imports", `${bad.id}.jsonl`);
    const raw = readFileSync(f, "utf8");
    for (const [name, text] of [["row", raw.replace('"text":"秘密一"', '"text":秘密一')], ["head", raw.replace('"file":', "小明")], ["null", raw.replace(/\n.*秘密一.*\n/, "\nnull\n")]]) {
      writeFileSync(f, text);
      const J = await import(`./imports.js?bad${name}` as string) as typeof I;
      assert.deepEqual([...J.withImports(readArchive())].map((m) => m.text).sort(), ["存檔的", "好的"].sort());
      assert.deepEqual([...J.withImports(readArchive(), U)].map((m) => m.text), ["存檔的"]);
      const missing = J.missingImports(U);
      assert.deepEqual(missing.map((m) => m.import), [bad.id]);
      assert.equal(J.missingImports(G).length, name === "head" ? 1 : 0, "說明壞了就不知道是哪個聊天室的，都要講");
      assert.doesNotMatch(JSON.stringify(missing), /秘密|小明|imports|enil-import/);
      await J.moveImport(bad.id, true);
      assert.deepEqual(J.missingImports(), []);
      await J.moveImport(bad.id, false);
    }
    writeFileSync(f, raw);
    void good;
    await fresh();
    for (const run of [
      () => I.previewImport(line, { path: join(dir, "沒有這個檔") }), () => importFile(one("09:00\t小明\t早"), { me: "陌生人" }), () => importFile(one("09:00\t小明\t早"), { chat: "秘密" }),
    ]) await assert.rejects(run, (e: Error) => !/沒有這個檔|陌生人|秘密|enil-import/.test(e.message));
  }

  // LINE 給的那一頁中間缺的，存檔或匯入有就補；起點不見了要講，不能當成到底
  {
    const ms = [1, 2, 3].map((i) => real(U, U, at(9, i), `第${i}則`));
    const r = await importFile(one("09:02\t小明\t匯入的", "10:00\t小明\t更晚"));
    const v = () => I.importedView(U)!.sync(archiveLines());
    const page = historyPage(v().list(), [ms[0], ms[2]], 5);
    assert.deepEqual(page.map((m) => [m.text, Boolean((m as any).archived)]), [["第1則", false], ["第2則", true], ["匯入的", true], ["第3則", false], ["更晚", true]]);
    const gone = v().list().find((m) => m.text === "更晚")!.id;
    assert.equal(historyPage(v().list(), [], 5, gone).length, 5);
    const late = real(U, U, at(10, 0, 5), "更晚");
    assert.ok(!v().list().some((m) => m.id === gone));
    assert.throws(() => historyPage(v().list(), [], 5, gone), /起點已失效/);

    // 翻頁時 LINE 給過、沒存檔的：只用來比對，搜尋到的仍是匯入的那份
    const given = { ...late, id: "424242", text: "匯入的", time: at(9, 2, 30) };
    v().serve([given]);
    assert.equal(v().list().filter((m) => m.text === "匯入的").length, 1);
    assert.deepEqual([...I.withImports(readArchive())].filter((m) => m.text === "匯入的").map((m) => m.imported), [r.id]);
    appendArchive(given);
    assert.deepEqual([...I.withImports(readArchive())].filter((m) => m.text === "匯入的").map((m) => m.id), [given.id]);
    await fresh();
  }

  // 翻過頁之後，搜尋的結果（含定位出來的時間）跟沒翻過一模一樣；存檔的先配對
  for (const stored of [10, 30, 50]) for (const first of [true, false]) {
    if (first) real(U, U, at(9, 0, stored), "好");
    real(U, U, at(9, 2, stored), "丙");
    await importFile(one("09:02\t小明\t丙"));
    await importFile(one("09:00\t小明\t好", "09:00\t小明\t嗯", "09:01\t小明\t甲"));
    await importFile(one("09:00\t小明\t好", "09:00\t小明\t好", "09:00\t小明\t嗯", "09:01\t小明\t甲", "09:01\t小明\t乙", "09:01\t小明\t丁"));
    const v = () => I.importedView(U)!.sync(archiveLines());
    const give = (id: string, time: number, text: string) => v().serve([{ id, chat: U, from: U, fromName: "小明", text, time, contentType: "NONE" } as Msg]);
    give("9001", at(9, 0, 30), "好");
    give("9002", at(9, 0, 5), "嗯");
    give("9003", at(9, 1, 40), "甲");
    give("9005", at(9, 2, 30), "丙");
    v().list();
    if (!first) real(U, U, at(9, 0, stored), "好"); // 翻頁之後才存的
    const key = (ms: Iterable<Msg>) => [...ms].map((m) => [m.id, m.time, m.text].join()).sort();
    const clean = await import(`./imports.js?clean${stored}${first}` as string) as typeof I;
    assert.deepEqual(key(I.withImports(readArchive())), key(clean.withImports(readArchive())), `存檔在第 ${stored} 秒，${first ? "先存" : "後存"}`);
    assert.equal(texts().filter((t) => t === "丙").length, 1);
    const shown = v().list().map((m) => m.text);
    assert.deepEqual(["好", "嗯", "甲", "乙"].map((t) => shown.filter((x) => x === t).length), [2, 1, 1, 1], "聊天室裡也不多不少");
    // LINE 給過的是編輯後的，存檔先收到編輯前的：一樣只看存檔
    give("9004", at(9, 1, 50), "乙");
    v().list();
    const edited = (id: string, sec: number, text: string) => ({ id, chat: U, from: U, fromName: "小明", text, time: at(9, 1, sec), contentType: "NONE" } as Msg);
    appendArchive(edited("9004", 50, "改之前"));
    // 反過來：存檔先有編輯前的，翻頁才拿到編輯後的
    appendArchive(edited("9006", 55, "丁之前"));
    give("9006", at(9, 1, 55), "丁");
    const clean2 = await import(`./imports.js?edit${stored}${first}` as string) as typeof I;
    assert.deepEqual(key(I.withImports(readArchive())), key(clean2.withImports(readArchive())));
    // 聊天室最後看到的：LINE 給的新版只出現一次，匯入的那則不重複
    const page = historyPage(v().list(), [edited("9004", 50, "乙"), edited("9006", 55, "丁")], 50).map((m) => m.text);
    assert.deepEqual(["好", "嗯", "甲", "乙", "丁", "改之前", "丁之前"].map((t) => page.filter((x) => x === t).length), [2, 1, 1, 1, 1, 0, 0], "編輯過的不重複");
    await fresh();
  }

  // 一通看不出結果的真通話，最多抵掉一種結果；同結果換語言寫還是同一通
  for (const how of ["存檔", "翻頁"]) {
    const g = (...rows: string[]) => importFile(one(...rows), { chat: U });
    await g("09:01\t小明\tMissed call");
    await g("09:01\t小明\tNo answer");
    await g("09:01\t小明\t未接來電");
    assert.equal(all().length, 2);
    const call = { id: "9100", chat: U, from: U, fromName: "小明", text: "", time: at(9, 1, 20), contentType: "CALL" } as Msg;
    if (how === "存檔") appendArchive(call); else I.importedView(U)!.sync(archiveLines()).serve([call]);
    assert.deepEqual(I.importedView(U)!.sync(archiveLines()).list().map((m) => m.text).sort(), ["", "No answer"], how);
    await fresh();
  }

  // 網頁傳來的檔：預覽或匯入正在用的時候，取消與逾時都不能把它清掉
  {
    const U2 = await import("./import-upload.js");
    const { createHash } = await import("node:crypto");
    const bytes = Buffer.from(txt("與神同行的聊天記錄", "09:00\tAmy\t上傳的一句", "09:01\tAmy\t上傳的兩句"));
    const send = () => {
      const s = U2.uploadStart({ name: "網頁.txt", size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
      U2.uploadChunk({ upload: s.upload, offset: 0, b64: bytes.toString("base64") });
      return s.upload;
    };
    const slow = () => { let go!: () => void; hold = new Promise((r) => go = r); return go; };
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

    // 預覽中取消：不取消，預覽照常完成，之後還能匯入
    const id = send();
    let go = slow();
    const preview = I.previewImport(line, { upload: id, chat: G2 });
    await wait(20);
    assert.deepEqual(U2.uploadCancel({ upload: id }), { canceled: false, reason: "正在處理，沒有取消" });
    go();
    assert.equal((await preview).total, 2);

    // 使用中逾時：不清掉，用完才重新計時
    U2.setUploadKeep(50);
    go = slow();
    const again = I.previewImport(line, { upload: id, chat: G2 });
    await wait(150);
    go();
    assert.equal((await again).total, 2);
    U2.setUploadKeep(10 * 60_000);

    // 失敗後可以重試
    await assert.rejects(I.runImport(line, { upload: id, chat: G2 }), /還有問題/);
    // 匯入中取消：不取消，照樣匯入；成功後就不留了
    go = slow();
    const run = I.runImport(line, { upload: id, chat: G, me: "" });
    await wait(20);
    assert.equal(U2.uploadCancel({ upload: id }).canceled, false);
    assert.throws(() => U2.uploadStart({ size: 3, sha256: "1".repeat(64) }), /正在收另一個檔/, "取消沒成功，不能換檔");
    go();
    assert.equal((await run).added, 2);
    assert.throws(() => U2.uploadChunk({ upload: id, offset: 0, b64: "" }), /過期/);
    assert.equal(U2.uploadCancel({ upload: id }).canceled, false, "舊的再取消，照實說沒有取消");
    // 新的檔不會被舊的操作清掉
    const fresh2 = U2.uploadStart({ size: 3, sha256: "1".repeat(64) });
    assert.equal(U2.uploadCancel({ upload: id }).canceled, false);
    assert.equal(U2.uploadStart({ size: 3, sha256: "1".repeat(64) }).upload, fresh2.upload);
    assert.equal(U2.uploadCancel({ upload: fresh2.upload }).canceled, true);
    // 同時給 upload 和 path 不行
    await assert.rejects(I.previewImport(line, { upload: send(), path: file("x") }), /upload 和 path 只能給一個/);
    U2.uploadCancel({});
    await fresh();
  }

  // 問 LINE 的次數：預覽再匯入，清單和成員都只問一次
  {
    asked.length = 0;
    const path = file(txt("與神同行的聊天記錄", "09:00\tAmy\t獨一無二的一句"));
    const M = await import("./imports.js?asked" as string) as typeof I;
    await M.previewImport(line, { path });
    const r = await M.runImport(line, { path, me: "" });
    assert.deepEqual(asked, ["list", "members"]);
    // 再預覽就重新問；換了連線不沿用
    await M.previewImport(line, { path });
    assert.equal(asked.length, 4);
    await assert.rejects(M.runImport({ ...line }, { path, me: "" }), /匯入過/);
    assert.equal(asked.length, 6);
    await M.moveImport(r.id, true);
    await M.deleteImport(r.id);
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
    // 一則真的對到三則一樣的，不算三次
    const same = one(...Array.from({ length: 3 }, () => "10:00\t小明\t第0句話"));
    assert.deepEqual((await I.previewImport(line, { path: file(same) })).warnings, []);
    for (let i = 0; i < 3; i++) real(U, U, at(9, 30, i), "連發");
    assert.deepEqual((await I.previewImport(line, { path: file(one("10:30\t小明\t連發")) })).warnings, [], "存檔裡同一分鐘連發的也只算一次");
    const p = await I.previewImport(line, { path: file(off) });
    assert.deepEqual([p.warnings, p.duplicates], [[{ type: "hours-off", hours: -1 }], 0]);
    assert.equal((await I.previewImport(line, { path: file(off), shiftHours: -1 })).duplicates, 4);
  }
  console.log("import ok");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
