// 網頁分段下載的自我檢查：npx tsx export-download.test.ts
//
// 不碰 LINE，也不寫任何檔：做好的檔只在記憶體。
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const dir = mkdtempSync(join(tmpdir(), "enil-download-"));
process.env.ENIL_STATE_DIR = dir;

import assert from "node:assert";
const D = await import("./export-download.js");

const text = "開頭" + "中".repeat(D.DOWNLOAD_CHUNK) + "結尾"; // 超過兩段，中文字跨在分段的地方
const want = Buffer.from(text);
const pull = (id: string, from = 0) => {
  const parts: Buffer[] = [];
  for (let at = from; ;) {
    const p = D.downloadChunk({ download: id, offset: at });
    const b = Buffer.from(p.b64, "base64");
    assert.ok(b.length <= D.DOWNLOAD_CHUNK);
    parts.push(b);
    at += b.length;
    if (p.done) return Buffer.concat(parts);
  }
};

// 拿完核對雜湊；中途斷掉從斷掉的地方接著拿
const s = D.offer(D.ticket(), "聊天.txt", text);
assert.deepEqual([s.name, s.size, s.sha256, s.chunk], ["聊天.txt", want.length, createHash("sha256").update(want).digest("hex"), D.DOWNLOAD_CHUNK]);
assert.ok(pull(s.download).equals(want));
const first = Buffer.from(D.downloadChunk({ download: s.download, offset: 0 }).b64, "base64");
assert.ok(Buffer.concat([first, pull(s.download, first.length)]).equals(want), "斷線後接著拿");
assert.ok(pull(s.download, 5).equals(want.subarray(5)), "從任何拿到過的位置接著拿");
for (const offset of [-1, want.length, 1.5, "0", undefined]) assert.throws(() => D.downloadChunk({ download: s.download, offset }), /offset/);
assert.throws(() => D.downloadChunk({ download: "別的", offset: 0 }), /重新匯出/);

// 新的匯出取代舊的；取消後拿不到
const s2 = D.offer(D.ticket(), "另一個.txt", "x");
assert.throws(() => D.downloadChunk({ download: s.download, offset: 0 }), /取代/);
assert.deepEqual(D.downloadCancel({ download: s.download }), { canceled: false, reason: "沒有這次匯出" });
assert.deepEqual(D.downloadCancel({ download: s2.download }), { canceled: true });
assert.throws(() => D.downloadChunk({ download: s2.download, offset: 0 }), /過期/);

// 沒動靜就丟掉；每拿一段重新計時
D.setDownloadKeep(150);
const s3 = D.offer(D.ticket(), "等等.txt", text);
await new Promise((r) => setTimeout(r, 100));
D.downloadChunk({ download: s3.download, offset: 0 });
await new Promise((r) => setTimeout(r, 100));
assert.ok(pull(s3.download).equals(want), "拿過一段，重新計時");
await new Promise((r) => setTimeout(r, 300));
assert.throws(() => D.downloadChunk({ download: s3.download, offset: 0 }), /過期/, "過期就丟掉");

// 慢的 A 先開始、快的 B 後開始：留下的是 B，A 回錯誤；排在後面、已經被取代的不讀內容
D.setDownloadKeep(60_000);
let release: (() => void) | undefined;
const ta = D.ticket();
const a = D.inTurn(ta, async () => { await new Promise<void>((ok) => { release = ok; }); return D.offer(ta, "A.enilbackup", "A"); });
while (!release) await new Promise((ok) => setImmediate(ok)); // A 已經開始做了
const tq = D.ticket();
let read = false;
const queued = D.inTurn(tq, async () => { read = true; return D.offer(tq, "Q.enilbackup", "Q"); });
const b = D.offer(D.ticket(), "B.txt", "B");
assert.equal(D.downloadChunk({ download: b.download, offset: 0 }).b64, Buffer.from("B").toString("base64"));
release!();
await assert.rejects(a, /更新的匯出/, "先開始的做好了也不會擠掉後開始的");
await assert.rejects(queued, /更新的匯出/);
assert.equal(read, false, "被取代的輪到時不讀內容");
assert.equal(D.downloadChunk({ download: b.download, offset: 0 }).b64, Buffer.from("B").toString("base64"), "B 還在");

// 失敗不清掉原本那份；排隊的照樣輪得到
const tf = D.ticket();
await assert.rejects(D.inTurn(tf, async () => { throw new Error("做不出來"); }), /做不出來/);
assert.equal(D.downloadChunk({ download: b.download, offset: 0 }).b64, Buffer.from("B").toString("base64"), "失敗不清掉原本那份");
const tn = D.ticket();
const n = await D.inTurn(tn, async () => D.offer(tn, "N.txt", "N"));
assert.equal(D.downloadChunk({ download: n.download, offset: 0 }).done, true, "失敗之後排隊的照常做");

// 後開始的還在排隊時，先開始的做好了也不放；已經放好的那份照樣能拿
{
  const keepN = n.download;
  let go: (() => void) | undefined;
  const t1 = D.ticket();
  const a1 = D.inTurn(t1, async () => { await new Promise<void>((ok) => { go = ok; }); return D.offer(t1, "A1.enilbackup", "A1"); });
  while (!go) await new Promise((ok) => setImmediate(ok));
  const t2 = D.ticket();
  const b2 = D.inTurn(t2, async () => { throw new Error("B 做不出來"); }); // B 還在排隊
  go!();
  await assert.rejects(a1, /更新的匯出/, "B 還在排隊，A 做好也不放");
  await assert.rejects(b2, /B 做不出來/);
  assert.equal(D.downloadChunk({ download: keepN, offset: 0 }).b64, Buffer.from("N").toString("base64"), "已經放好的舊檔，後面失敗了仍可拿");
}
// 後開始的先做好、又被取消，先開始的做好時也不放
{
  let go: (() => void) | undefined;
  const t1 = D.ticket();
  const a1 = D.inTurn(t1, async () => { await new Promise<void>((ok) => { go = ok; }); return D.offer(t1, "A2.enilbackup", "A2"); });
  while (!go) await new Promise((ok) => setImmediate(ok));
  const b3 = D.offer(D.ticket(), "B3.txt", "B3");
  assert.deepEqual(D.downloadCancel({ download: b3.download }), { canceled: true });
  go!();
  await assert.rejects(a1, /更新的匯出/, "B 取消了，A 做好也不放");
  assert.throws(() => D.downloadChunk({ download: b3.download, offset: 0 }), /過期/);
}

assert.deepEqual(readdirSync(dir), [], "沒有寫任何檔");
rmSync(dir, { recursive: true, force: true });
console.log("export-download ok");
