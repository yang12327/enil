// 匯出 txt、完整備份與還原的自我檢查：npx tsx export.test.ts
//
// 不碰 LINE，對話都是編的。狀態目錄是暫存的。
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const dir = mkdtempSync(join(tmpdir(), "enil-export-"));
process.env.ENIL_STATE_DIR = dir;

import assert from "node:assert";
import type { Msg } from "./line.js";
const { appendArchive, readArchive } = await import("./archive.js");
const I = await import("./imports.js");
const E = await import("./export.js");
const { parseLineTxt } = await import("./line-txt.js");

const ME = "u" + "0".repeat(32), U = "u" + "1".repeat(32), G = "c" + "2".repeat(32), OTHER = "u" + "9".repeat(32);
const line = {
  me: { mid: ME, displayName: "我自己" },
  chats: async () => [], chatList: async () => [{ mid: U, name: "小明", type: "USER", lastTime: 1, unread: 0 }],
  squareChats: () => [], members: async () => [], nameOf: async () => "小明",
} as any;
const at = (d: number, h: number, min: number, s = 0) => new Date(2026, 4, d, h, min, s).getTime();
let seq = 5000;
const real = (chat: string, from: string, fromName: string, time: number, text: string, x: Partial<Msg> = {}): Msg => {
  const m = { id: String(++seq), chat, from, fromName, text, time, contentType: "NONE", decryptFailed: false, hasMedia: false, ...x } as Msg;
  appendArchive(m);
  return m;
};
const out = mkdtempSync(join(tmpdir(), "enil-export-out-"));
let n = 0;
const file = (s: string, ext = "txt") => { const f = join(out, `檔${++n}.${ext}`); writeFileSync(f, s); return f; };
/** 狀態目錄裡每個檔的名字與內容。 */
const disk = (d = dir): string[] => existsSync(d) ? readdirSync(d, { withFileTypes: true }).flatMap((f) => f.isDirectory() ? disk(join(d, f.name)) : [`${f.name} ${readFileSync(join(d, f.name), "utf8")}`]).sort() : [];
const all = () => [...I.withImports(readArchive())].map((m) => ({ id: m.id, chat: m.chat, time: m.time, from: m.from, fromName: m.fromName, text: m.text }))
  .sort((a, b) => a.time - b.time || (a.id < b.id ? -1 : 1));
async function empty() {
  for (const { id, removed } of I.listImports()) { if (!removed) await I.moveImport(id, true); await I.deleteImport(id); }
  rmSync(join(dir, "archive.jsonl"), { force: true });
}
const fails = async (work: () => Promise<unknown>, re: RegExp, what: string) => {
  const before = disk();
  await assert.rejects(work, re, what);
  assert.deepEqual(disk(), before, `${what}：什麼都沒寫`);
};

// ---- 1. txt 再匯入：則數、分鐘、名字、內容相同，含多行、引號、Tab
{
  const msgs = [
    real(U, U, "小明", at(1, 9, 5, 30), "早安"),
    real(U, ME, "我自己", at(1, 9, 5, 40), "第一行\n第二行有\"引號\"\n\n空一行之後"),
    real(U, U, "小明", at(1, 23, 59), "中間\t有 Tab\t兩個"),
    real(U, U, "小明", at(2, 0, 1), "\"開頭就是引號"),
    real(U, ME, "我自己", at(2, 0, 2), "多行\n最後是引號\""),
    real(U, U, "小明", at(2, 8, 0), "", { contentType: "IMAGE", hasMedia: true }),
    real(U, "", "", at(2, 8, 1), "小明已收回訊息"),
  ];
  const txt = E.toLineTxt("小明", true, msgs, new Date(at(9, 12, 0)));
  const r = parseLineTxt(Buffer.from(txt));
  assert.equal(r.header?.chatName, "小明");
  assert.equal(r.header?.direct, true);
  assert.equal(r.messages.length, msgs.length, "則數相同");
  r.messages.forEach((p, i) => {
    const d = new Date(msgs[i].time);
    const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    assert.equal(`${p.date} ${p.time}`, `${day} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`, `第 ${i + 1} 則的分鐘`);
    assert.equal(p.name ?? "", msgs[i].fromName, `第 ${i + 1} 則的名字`);
    assert.equal(p.text, msgs[i].text || "[照片]", `第 ${i + 1} 則的內容`);
  });
  assert.equal(r.messages[5].kind, "photo");
  assert.equal(r.messages[6].kind, "unsent");

  // 真的匯入一次：另外放的聊天室裡，每一則都在
  const res = await I.runImport(line, { path: file(txt), separate: true, me: "我自己" });
  assert.equal(res.added, msgs.length, "匯入 enil 後每一則都在");
  const back = all().filter((m) => m.chat === res.chat!.mid);
  assert.deepEqual(back.map((m) => [m.fromName, m.text]), msgs.map((m) => [m.fromName, m.text || "[照片]"]));
  assert.deepEqual(back.map((m) => Math.floor(m.time / 60_000)), msgs.map((m) => Math.floor(m.time / 60_000)));

  // 聊天室名字當檔名
  assert.equal(E.fileNameOf("a/b:c*?"), "a_b_c__.txt");
  assert.equal(E.fileNameOf(" . "), "chat.txt");
  assert.equal(E.fileNameOf("CON"), "_CON.txt", "Windows 不給的名字");
  const long = "長".repeat(100);
  assert.ok(E.fileNameOf(long, 2).endsWith(" (2).txt") && E.fileNameOf(long, 2) !== E.fileNameOf(long), "名字很長也加得上序號");
  // 群組的檔頭沒有「與」
  assert.match(E.toLineTxt("讀書會", false, []), /^\ufeff\[LINE\] 讀書會的聊天記錄\r\n/);
  await empty();
  console.log("過　 txt 再匯入：則數、分鐘、名字、內容相同（多行、引號、Tab）");
}

// ---- 2. 完整備份在空的狀態目錄還原
const PASS = "綠色的山 下雨的早上 7 隻貓";
const meta = (chat: string | null = null) => ({ account: ME, chat, created: 1 });
{
  const first = real(U, U, "小明", at(3, 10, 0), "原本的一則");
  const edited = real(U, ME, "我自己", at(3, 10, 1), "編輯前");
  appendArchive({ ...edited, text: "編輯後", mediaPath: join(dir, "media", "x") } as Msg); // 同一則的新版
  real(G, U, "小明", at(3, 11, 0), "群組裡的");
  const imp = await I.runImport(line, {
    path: file("[LINE] 與小明的聊天記錄\r\n儲存日期：2026/05/09 12:00\r\n\r\n2026/05/01（五）\r\n09:00\t小明\t舊的一則\r\n09:01\t我自己\t\"兩行\n的回覆\"\r\n"),
    chat: U, me: "我自己",
  });
  // 撤回的那批也放進備份，還原後一樣是撤回的
  const gone = await I.runImport(line, { path: file("[LINE] 與小明的聊天記錄\r\n儲存日期：2026/05/09 12:00\r\n\r\n2026/05/02（六）\r\n09:00\t小明\t撤回的\r\n"), chat: U, me: "" });
  await I.moveImport(gone.id, true);
  const want = all();
  assert.equal(want.length, 5);

  // 登入憑證、鑰匙之類的檔：備份不能有
  writeFileSync(join(dir, "storage.json"), JSON.stringify({ refreshToken: "假的憑證-RT-123", e2eeKey: "假的私鑰-E2EE-456" }));
  writeFileSync(join(dir, "vault.json"), JSON.stringify({ wrapped: "假的鑰匙-KEY-789" }));

  const plain = await E.makeBackup(meta(), I.backupContent());
  const locked = await E.makeBackup(meta(), I.backupContent(), PASS);
  const one = await E.makeBackup(meta(G), I.backupContent(G), PASS);
  // 太大的不寫：寫得出來就要還原得了
  await assert.rejects(() => E.makeBackup(meta(), I.backupContent(), PASS, 1000), /一個聊天室一個備份/);

  // 4. 沒有憑證、私鑰、鑰匙、本機路徑
  for (const b of [plain, locked]) {
    for (const secret of ["假的憑證", "假的私鑰", "假的鑰匙", "refreshToken", "mediaPath", dir.replaceAll("\\", "\\\\")]) assert.ok(!b.includes(secret), `備份裡沒有 ${secret}`);
  }
  assert.ok(plain.includes("原本的一則"), "沒密碼的是明文");
  // 3. 有密碼的搜不到明文
  for (const [b, what] of [[locked, "全部"], [one, "單一聊天室"]]) {
    for (const t of ["原本的一則", "編輯", "群組裡的", "舊的一則", "小明", "我自己", G, U, ME]) assert.ok(!b.includes(t), `有密碼的（${what}）搜不到 ${t}`);
  }
  assert.ok(plain.includes("撤回的"), "撤回的那批也在備份裡");
  assert.equal((await E.readBackup(plain)).total, 7, "總數：存檔 4 行（編輯過的兩版都在）＋匯入 3 則");

  rmSync(join(dir, "storage.json")); rmSync(join(dir, "vault.json"));
  await empty();
  assert.deepEqual(disk(), [], "空的狀態目錄");

  const lockedFile = file(locked, "enilbackup");
  // 3. 錯密碼、沒給密碼、截斷、改過：報錯，什麼都沒寫
  await fails(() => I.restoreBackup(ME, { path: lockedFile, passphrase: "完全不對的一組密碼啦" }), /密碼不對/, "錯密碼");
  await fails(() => I.restoreBackup(ME, { path: lockedFile }), /要給密碼/, "沒給密碼");
  const lines = locked.split("\n");
  await fails(() => I.restoreBackup(ME, { path: file(locked.slice(0, -40), "enilbackup"), passphrase: PASS }), /不完整|改過/, "最後一行被截斷");
  await fails(() => I.restoreBackup(ME, { path: file(lines.slice(0, -3).join("\n") + "\n", "enilbackup"), passphrase: PASS }), /不完整|改過/, "少了最後幾行");
  await fails(() => I.restoreBackup(ME, { path: file([...lines.slice(0, 2), ...lines.slice(3)].join("\n"), "enilbackup"), passphrase: PASS }), /不完整|改過/, "中間少一行");
  const flip = (s: string, i: number) => s.slice(0, i) + (s[i] === "A" ? "B" : "A") + s.slice(i + 1);
  await fails(() => I.restoreBackup(ME, { path: file([lines[0], flip(lines[1], 30), ...lines.slice(2)].join("\n"), "enilbackup"), passphrase: PASS }), /改過/, "內容改了一個字");
  await fails(() => I.restoreBackup(ME, { path: file([lines[0], lines[2], lines[1], ...lines.slice(3)].join("\n"), "enilbackup"), passphrase: PASS }), /改過/, "換了順序");
  await fails(() => I.restoreBackup(ME, { path: file(locked.replace(`"v":1`, `"v":1,"x":0`), "enilbackup"), passphrase: PASS }), /密碼不對|改過/, "說明改過");
  await fails(() => I.restoreBackup(ME, { path: file(plain.replace("原本的一則", "改過的一則"), "enilbackup") }), /檢查碼/, "沒密碼的被改過");
  await fails(() => I.restoreBackup(ME, { path: file("隨便一個檔\n") }), /不是 enil 的備份/, "不是備份檔");

  // 5. 別的帳號
  await fails(() => I.restoreBackup(OTHER, { path: lockedFile, passphrase: PASS }), /別的 LINE 帳號/, "別的帳號的備份");

  // 預覽不寫
  const p = await I.restoreBackup(ME, { path: lockedFile, passphrase: PASS, preview: true });
  assert.deepEqual([p.archive.added, p.archive.duplicates, p.imports.added.length], [3, 0, 2]);
  assert.deepEqual(disk(), [], "預覽不寫檔");

  const r1 = await I.restoreBackup(ME, { path: lockedFile, passphrase: PASS });
  assert.deepEqual(all(), want, "每一則的編號、時間、發話者、內容都一樣");
  assert.equal(all().find((m) => m.id === edited.id)?.text, "編輯後", "編輯過的用最後的版本");
  assert.equal(I.listImports().find((x) => x.id === imp.id)?.me, "我自己", "匯入的對應結果也回來了");
  assert.equal(I.listImports().find((x) => x.id === gone.id)?.removed, true, "撤回的還原後也是撤回的");
  await I.moveImport(gone.id, false);
  assert.ok(all().some((m) => m.text === "撤回的"), "可以放回來");
  await I.moveImport(gone.id, true);
  assert.deepEqual([I.hasRestored(U), I.hasRestored(G), I.hasRestored(OTHER)], [true, true, false], "翻頁時知道哪些聊天室有還原的");
  // LINE 給滿一頁、還原的那則落在中間：daemon 的 history 這時也走 historyPage，那則要在這一頁
  {
    const { historyPage } = await import("./import-merge.js");
    const { roomOf } = await import("./archive.js");
    const server = [{ ...want[0], id: "s1", time: first.time - 60_000 }, { ...want[0], id: "s2", time: edited.time + 60_000 }] as any[];
    const page = historyPage(roomOf(I.withRestored(readArchive()), U), server, 2);
    assert.ok(page.some((m) => m.id === edited.id), "還原的那則在這一頁，不會被跳過");
  }

  // 6. 同一份再還原：數量不變
  const r2 = await I.restoreBackup(ME, { path: lockedFile, passphrase: PASS });
  assert.deepEqual([r2.archive.added, r2.archive.duplicates, r2.imports.added.length, r2.imports.duplicates], [0, 3, 0, [imp.id, gone.id]]);
  assert.deepEqual(all(), want, "還原兩次，數量不變");
  // 只備份一個聊天室的，也是重複
  const r3 = await I.restoreBackup(ME, { path: file(one, "enilbackup"), passphrase: PASS });
  assert.equal(r3.archive.added, 0);
  assert.deepEqual(all(), want);

  // 可撤回：撤回存檔那批，那幾則就不見；放回來又在
  await I.moveImport(r1.archive.id, true);
  assert.equal(all().length, 2, "撤回後只剩匯入的那批");
  await I.moveImport(r1.archive.id, false);
  assert.deepEqual(all(), want);
  await assert.rejects(() => I.editImport(line, { import: r1.archive.id!, me: "" }), /沒有對應/);

  // 存檔裡已經有的：用原始編號去重，不會變兩則
  await empty();
  appendArchive(first);
  const again = await I.restoreBackup(ME, { path: file(plain, "enilbackup") });
  assert.deepEqual([again.archive.added, again.archive.duplicates], [2, 1], "存檔裡已經有的那則不再放");
  assert.deepEqual(all(), want, "不會變兩則");
  console.log("過　 完整備份：空的狀態目錄還原每一則都一樣；錯密碼、截斷、改過、別的帳號都報錯不寫；還原兩次數量不變");
}

// ---- 來源有讀不了的：不做出缺東西的備份
{
  await empty();
  real(U, U, "小明", at(5, 9, 0), "好好的一則");
  const fresh = async () => await import(`./imports.js?${Math.random()}`) as typeof I; // 重新看 imports/
  // 存檔有壞掉的一行
  writeFileSync(join(dir, "archive.jsonl"), readFileSync(join(dir, "archive.jsonl"), "utf8") + "壞掉的一行\n");
  assert.throws(() => I.backupContent(), /存檔有 1 行壞了/);
  rmSync(join(dir, "archive.jsonl"));
  real(U, U, "小明", at(5, 9, 0), "好好的一則");
  // 一批的說明壞了
  writeFileSync(join(dir, "imports", "badhead.jsonl"), "不是 JSON\n{}\n");
  let J = await fresh();
  assert.throws(() => J.backupContent(), (e: Error) => /badhead/.test(e.message) && !e.message.includes("不是 JSON"));
  rmSync(join(dir, "imports", "badhead.jsonl"));
  // 說明是好的，內容有一則壞了，而且之前沒讀過這一批
  const head = { id: "badrow", at: 1, file: "x.txt", hash: "h", chat: U, chatName: "小明", me: "", people: {}, given: [], timezone: "UTC", shiftHours: 0, total: 1, from: 1, to: 1, unknown: [] };
  writeFileSync(join(dir, "imports", "badrow.jsonl"), JSON.stringify(head) + "\n{壞掉的一則\n");
  J = await fresh();
  assert.throws(() => J.backupContent(), (e: Error) => /badrow/.test(e.message) && !e.message.includes("壞掉的一則"));
  await assert.rejects(() => E.makeBackup(meta(), { archive: [], batches: [{ head: JSON.stringify(head), rows: ["{壞掉的一則"] }] }), /badrow 有 1 則壞了/);
  rmSync(join(dir, "imports", "badrow.jsonl"));
  // 還原的存檔有一行壞了：整批不算，不會只出現前面幾則
  const good = JSON.stringify({ id: "9001", chat: U, from: U, fromName: "小明", text: "壞行前面的", time: at(5, 8, 0), contentType: "NONE" });
  writeFileSync(join(dir, "imports", "halfrest.jsonl"), JSON.stringify({ ...head, id: "halfrest", total: 2, restored: "archive" }) + "\n" + good + "\n{壞\n");
  J = await fresh();
  assert.ok(![...J.withImports(readArchive())].some((m) => m.id === "9001"), "整批讀得了才算進來");
  assert.deepEqual(J.missingImports().map((m) => m.import), ["halfrest"]);
  rmSync(join(dir, "imports", "halfrest.jsonl"));
  console.log("過　 來源有壞掉的行或批次：停下來說是哪一批、幾行，不做出缺東西的備份");
}

// ---- 第二次搬機、撤回的批次、分開備份、txt 讀不到的行
{
  const msgOf = (id: string, chat: string, text: string, time: number) => JSON.stringify({ id, chat, from: U, fromName: "小明", text, time, contentType: "NONE", decryptFailed: false, hasMedia: false });
  const restore = async (text: string) => I.restoreBackup(ME, { path: file(text, "enilbackup") });
  const textOf = (id: string) => all().find((m) => m.id === id);

  // 1. 搬過來之後才收到編輯，再備份、再搬一次：還是編輯後的，時間是原本的
  await empty();
  const t0 = at(6, 9, 0);
  await restore(await E.makeBackup(meta(), { archive: [msgOf("7001", U, "原本", t0)], batches: [] }));
  appendArchive({ ...JSON.parse(msgOf("7001", U, "編輯後", t0 + 5_000)) } as Msg);
  assert.equal(textOf("7001")?.text, "編輯後");
  const again = await E.makeBackup(meta(), I.backupContent());
  await empty();
  await restore(again);
  assert.deepEqual([textOf("7001")?.text, textOf("7001")?.time], ["編輯後", t0], "第二次搬機後是編輯後的內容、原本的時間");

  // 2. 撤回的直接寫到撤回的位置：那裡寫不了時報錯，排除後也不會變成看得到的
  await empty();
  const removedBatch = { head: JSON.stringify({ id: "rmone", at: 1, file: "x.txt", hash: "h", chat: U, chatName: "小明", me: "", people: {}, given: [], timezone: "UTC", shiftHours: 0, total: 1, from: t0, to: t0, unknown: [] }), rows: [JSON.stringify({ time: t0, fromName: "小明", text: "撤回的內容" })], removed: true };
  const withRemoved = await E.makeBackup(meta(), { archive: [], batches: [removedBatch] });
  rmSync(join(dir, "imports", "removed"), { recursive: true, force: true });
  writeFileSync(join(dir, "imports", "removed"), "擋路"); // 撤回的資料夾建不起來
  await assert.rejects(() => restore(withRemoved));
  rmSync(join(dir, "imports", "removed"));
  const J = await import(`./imports.js?${Math.random()}`) as typeof I; // 像重開一樣重新看 imports/
  assert.ok(!J.listImports().some((x) => x.id === "rmone"), "失敗的那批沒有留下來");
  assert.ok(![...J.withImports(readArchive())].some((m) => m.text === "撤回的內容"));
  await restore(withRemoved);
  assert.ok(existsSync(join(dir, "imports", "removed", "rmone.jsonl")) && !existsSync(join(dir, "imports", "rmone.jsonl")), "直接在撤回的位置");
  assert.equal(I.listImports().find((x) => x.id === "rmone")?.removed, true);

  // 3. 撤回的還原存檔含兩個聊天室，分開備份再各自還原：兩個聊天室的都回來，同一份重跑不會多
  await empty();
  const two = await restore(await E.makeBackup(meta(), { archive: [msgOf("7101", U, "一對一的", t0), msgOf("7102", G, "群組的", t0)], batches: [] }));
  await I.moveImport(two.archive.id, true);
  const [onlyU, onlyG] = [await E.makeBackup(meta(U), I.backupContent(U)), await E.makeBackup(meta(G), I.backupContent(G))];
  await empty();
  const [ru, rg] = [await restore(onlyU), await restore(onlyG)];
  assert.deepEqual([ru.imports.added.length, rg.imports.added.length], [1, 1], "第二個聊天室的不會被當成重複");
  assert.equal((await restore(onlyG)).imports.added.length, 0, "同一份重跑不會多");
  for (const x of I.listImports()) { assert.equal(x.removed, true, "還原後仍是撤回的"); await I.moveImport(x.id, false); }
  assert.deepEqual(all().map((m) => m.text).sort(), ["一對一的", "群組的"]);

  // 4. txt：壞掉的行也算讀不到
  await empty();
  real(U, U, "小明", t0, "好的一則");
  writeFileSync(join(dir, "archive.jsonl"), readFileSync(join(dir, "archive.jsonl"), "utf8") + "{壞掉\n");
  const ex = I.exportMessages(U);
  assert.deepEqual([ex.chats.get(U)?.length, ex.unreadable], [1, 1]);
  rmSync(join(dir, "archive.jsonl"));
  console.log("過　 第二次搬機是最新版本；撤回的直接寫到撤回的位置；分開備份的撤回資料都回得來；txt 壞行也算讀不到");

  // 5. 搬過來的一大批（20 萬則）再備份：整份、單房都備得出來，版本順序不變
  await empty();
  const N = 200_000;
  const big = Array.from({ length: N }, (_, i) => msgOf(String(800000 + i), U, "第" + i, t0 + i));
  await restore(await E.makeBackup(meta(), { archive: [...big, msgOf("7201", G, "群組的", t0)], batches: [] }));
  appendArchive(JSON.parse(msgOf("800000", U, "這台改過的", t0)) as Msg);
  for (const [c, n] of [[undefined, N + 2], [U, N + 1]] as const) {
    const a = I.backupContent(c).archive;
    assert.equal(a.length, n);
    assert.equal(JSON.parse(a[0]).text, "第0", "還原的在前");
    assert.equal(JSON.parse(a.at(-1)!).text, "這台改過的", "這台的在後");
  }

  // 6. 沒切開的撤回批沿用原編號
  const whole = await restore(await E.makeBackup(meta(), { archive: [msgOf("7301", U, "只有一間", t0)], batches: [] }));
  await I.moveImport(whole.archive.id, true);
  assert.ok(I.backupContent(U).batches.some((b) => JSON.parse(b.head).id === whole.archive.id), "單房的整批不換編號");

  // 7. 還原中途失敗：已經寫好、後來刪掉的那批，讀的人在中途也看不到、之後也看不到
  await empty();
  const plain = (id: string, text: string, removed: boolean) => ({ head: JSON.stringify({ id, at: 1, file: "x.txt", hash: id, chat: U, chatName: "小明", me: "", people: {}, given: [], timezone: "UTC", shiftHours: 0, total: 1, from: t0, to: t0, unknown: [] }), rows: [JSON.stringify({ time: t0, fromName: "小明", text })], ...(removed && { removed: true }) });
  await restore(await E.makeBackup(meta(), { archive: [], batches: [plain("oldone", "舊的", false)] }));
  const failing = await E.makeBackup(meta(), { archive: [], batches: [plain("newone", "新的", false), plain("rmtwo", "撤回的", true)] });
  mkdirSync(join(dir, "imports", "removed", "rmtwo.jsonl.tmp"), { recursive: true }); // 撤回那批寫不進去（像磁碟滿）
  const texts = () => [...I.withImports(readArchive())].filter((m) => m.chat === U).map((m) => m.text).sort();
  assert.deepEqual(texts(), ["舊的"]);
  let done = false;
  const running = restore(failing).finally(() => { done = true; });
  running.catch(() => {});
  const seen: string[][] = [];
  while (!done && !existsSync(join(dir, "imports", "newone.jsonl"))) await new Promise((ok) => setImmediate(ok));
  if (!done) seen.push(texts());
  await assert.rejects(running);
  rmSync(join(dir, "imports", "removed", "rmtwo.jsonl.tmp"), { recursive: true });
  assert.deepEqual(seen, [["舊的"]], "寫到一半時還看不到");
  assert.ok(!existsSync(join(dir, "imports", "newone.jsonl")));
  assert.deepEqual(texts(), ["舊的"], "失敗後搜尋不到");
  assert.deepEqual(I.exportMessages(U).chats.get(U)?.map((m) => m.text), ["舊的"], "失敗後匯出不到");
  console.log("過　 大批次再備份不會爆；沒切開的撤回批不換編號；還原失敗前後都看不到沒留下的批");
}

// ---- CLI：export／backup／restore 的流程（daemon 換成直接叫同一組函式）
{
  const { runExportCommand } = await import("./export-cli.js");
  let unread: number | undefined;
  const ask = async (req: any) => {
    try {
      const data = req.cmd === "exportTxt" ? { chats: [...I.exportMessages(req.chat).chats].map(([mid, messages]) => ({ mid, name: mid === U ? "小明" : "讀書會", direct: mid.startsWith("u"), messages })), unreadable: unread }
        : req.cmd === "exportBackup" ? { meta: meta(req.chat ?? null), content: I.backupContent(req.chat) }
        : await I.restoreBackup(ME, req);
      return { ok: true, data };
    } catch (err) { return { ok: false, error: (err as Error).message }; }
  };
  /** 依序回答的問題；問到沒準備的就失敗。 */
  const answers = (...a: string[]) => async (q: string) => { assert.ok(a.length, `沒預期會問：${q}`); return a.shift()!; };
  const quiet = async (work: () => Promise<number>) => {
    const log = console.log, err = console.error;
    const said: string[] = [];
    console.log = console.error = (s: string) => said.push(String(s));
    // cli.ts 接住丟出來的錯，印出來、exit 1
    try { return { code: await work().catch((e) => { said.push(e.message); return 1; }), said: said.join("\n") }; } finally { console.log = log; console.error = err; }
  };
  await empty();
  real(U, U, "小明", at(4, 9, 0), "給 CLI 的一則");
  real(G, U, "小明", at(4, 9, 1), "群組的一則");

  const folder = join(out, "全部");
  let r = await quiet(() => runExportCommand("export", ["--all", folder], ask, answers()));
  assert.equal(r.code, 0);
  assert.match(r.said, /沒有加密/, "提醒這是沒加密的檔案");
  assert.deepEqual(readdirSync(folder).sort(), ["小明.txt", "讀書會.txt"], "一個聊天室一個檔");
  r = await quiet(() => runExportCommand("export", ["--all", folder], ask, answers()));
  assert.match(r.said, /已經有東西/, "不蓋掉別的檔");
  assert.ok(r.said.indexOf("沒有加密") < r.said.indexOf("已經有東西"), "寫檔前就提醒");
  unread = 2;
  r = await quiet(() => runExportCommand("export", [U, join(out, "部分.txt")], ask, answers()));
  assert.equal(r.code, 1, "有幾行讀不到：照樣匯出，但要講");
  assert.match(r.said, /2 行/);
  assert.ok(existsSync(join(out, "部分.txt")));
  // 整份都讀不到：先講讀不到幾行，不能說成沒存過
  r = await quiet(() => runExportCommand("export", [U, join(out, "空.txt")], async () => ({ ok: true, data: { chats: [], unreadable: 2 } }), answers()));
  assert.equal(r.code, 1);
  assert.match(r.said, /2 行讀不到/);
  assert.doesNotMatch(r.said, /沒有存過/);
  unread = undefined;

  const locked = join(out, "有密碼.enilbackup");
  r = await quiet(() => runExportCommand("backup", ["--all", locked], ask, answers(PASS, PASS)));
  assert.equal(r.code, 0);
  assert.match(r.said, /不含：登入憑證、E2EE 私鑰、加密鑰匙、照片影片/, "寫明不含哪些");
  assert.ok(!readFileSync(locked, "utf8").includes("給 CLI"));
  r = await quiet(() => runExportCommand("backup", ["--all", join(out, "短.enilbackup")], ask, answers("太短", "太短")));
  assert.match(r.said, /太短/);
  assert.ok(!existsSync(join(out, "短.enilbackup")));
  r = await quiet(() => runExportCommand("backup", [U, join(out, "沒密碼.enilbackup"), "--no-password"], ask, answers("no")));
  assert.equal(r.code, 1, "不設密碼要再確認一次，沒確認就不寫");
  assert.ok(!existsSync(join(out, "沒密碼.enilbackup")));
  r = await quiet(() => runExportCommand("backup", [U, join(out, "沒密碼.enilbackup"), "--no-password"], ask, answers("yes")));
  assert.equal(r.code, 0);
  assert.ok(readFileSync(join(out, "沒密碼.enilbackup"), "utf8").includes("給 CLI"));
  r = await quiet(() => runExportCommand("backup", [U, join(out, "沒密碼2.enilbackup"), "--no-password", "--yes"], ask, answers()));
  assert.equal(r.code, 0, "參數給齊了就不用問");

  await empty();
  r = await quiet(() => runExportCommand("restore", [locked], ask, answers(PASS)));
  assert.equal(r.code, 2, "沒有 --yes 只預覽");
  assert.deepEqual(all(), []);
  r = await quiet(() => runExportCommand("restore", [locked, "--yes"], ask, answers(PASS)));
  assert.equal(r.code, 0);
  assert.deepEqual(all().map((m) => m.text), ["給 CLI 的一則", "群組的一則"]);
  console.log("過　 CLI：全部匯出一個聊天室一個檔、提醒沒加密；備份要密碼或再確認；還原先預覽");
}

rmSync(dir, { recursive: true, force: true });
rmSync(out, { recursive: true, force: true });
console.log("export ok");
