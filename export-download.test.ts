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
const s = D.offer("聊天.txt", text);
assert.deepEqual([s.name, s.size, s.sha256, s.chunk], ["聊天.txt", want.length, createHash("sha256").update(want).digest("hex"), D.DOWNLOAD_CHUNK]);
assert.ok(pull(s.download).equals(want));
const first = Buffer.from(D.downloadChunk({ download: s.download, offset: 0 }).b64, "base64");
assert.ok(Buffer.concat([first, pull(s.download, first.length)]).equals(want), "斷線後接著拿");
assert.ok(pull(s.download, 5).equals(want.subarray(5)), "從任何拿到過的位置接著拿");
for (const offset of [-1, want.length, 1.5, "0", undefined]) assert.throws(() => D.downloadChunk({ download: s.download, offset }), /offset/);
assert.throws(() => D.downloadChunk({ download: "別的", offset: 0 }), /重新匯出/);

// 新的匯出取代舊的；取消後拿不到
const s2 = D.offer("另一個.txt", "x");
assert.throws(() => D.downloadChunk({ download: s.download, offset: 0 }), /取代/);
assert.deepEqual(D.downloadCancel({ download: s.download }), { canceled: false, reason: "沒有這次匯出" });
assert.deepEqual(D.downloadCancel({ download: s2.download }), { canceled: true });
assert.throws(() => D.downloadChunk({ download: s2.download, offset: 0 }), /過期/);

// 沒動靜就丟掉；每拿一段重新計時
D.setDownloadKeep(150);
const s3 = D.offer("等等.txt", text);
await new Promise((r) => setTimeout(r, 100));
D.downloadChunk({ download: s3.download, offset: 0 });
await new Promise((r) => setTimeout(r, 100));
assert.ok(pull(s3.download).equals(want), "拿過一段，重新計時");
await new Promise((r) => setTimeout(r, 300));
assert.throws(() => D.downloadChunk({ download: s3.download, offset: 0 }), /過期/, "過期就丟掉");

assert.deepEqual(readdirSync(dir), [], "沒有寫任何檔");
rmSync(dir, { recursive: true, force: true });
console.log("export-download ok");
