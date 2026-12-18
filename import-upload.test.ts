// 網頁分段上傳的自我檢查：npx tsx import-upload.test.ts
//
// 不碰 LINE，也不寫任何檔：內容只在記憶體。
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const dir = mkdtempSync(join(tmpdir(), "enil-upload-"));
process.env.ENIL_STATE_DIR = dir;

import assert from "node:assert";
const U = await import("./import-upload.js");

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const file = Buffer.from("[LINE] 與小明的聊天記錄\r\n\r\n2026/05/01（五）\r\n" + "09:00\t小明\t中文字會被切在段落中間\r\n".repeat(60_000));
const parts = (b: Buffer) => Array.from({ length: Math.ceil(b.length / U.UPLOAD_CHUNK) }, (_, i) => b.subarray(i * U.UPLOAD_CHUNK, (i + 1) * U.UPLOAD_CHUNK));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

try {
  assert.ok(file.length > 2 * U.UPLOAD_CHUNK, "要分好幾段");
  // 分段傳，中途斷線，回來從斷掉的地方接著傳；整個過程不寫檔
  {
    const start = { name: "../../聊天.txt", size: file.length, sha256: sha(file) };
    const s = U.uploadStart(start);
    assert.deepEqual([s.received, s.done, s.chunk], [0, false, 1024 * 1024]);
    const [first, ...rest] = parts(file);
    U.uploadChunk({ upload: s.upload, offset: 0, b64: first.toString("base64") });
    assert.throws(() => U.borrow(s.upload), /還沒傳完/);
    // 斷線，回來再問一次：同一個檔就接著傳
    const again = U.uploadStart(start);
    assert.deepEqual([again.upload, again.received], [s.upload, first.length]);
    assert.throws(() => U.uploadChunk({ upload: s.upload, offset: 0, b64: first.toString("base64") }), new RegExp(`從第 ${first.length} 個`));
    assert.throws(() => U.uploadStart({ ...start, size: 10 }), /正在收另一個檔/);
    let at = first.length, last;
    for (const p of rest) { last = U.uploadChunk({ upload: s.upload, offset: at, b64: p.toString("base64") }); at += p.length; }
    assert.equal(last!.done, true);
    const got = U.borrow(s.upload);
    assert.deepEqual([got.name, got.bytes.equals(file)], ["聊天.txt", true]);
    assert.deepEqual(readdirSync(dir), [], "不寫任何檔");
    assert.deepEqual(U.uploadCancel({ upload: s.upload }), { canceled: false, reason: "正在處理，沒有取消" });
    got.release(false);
    assert.equal(got.bytes.equals(file), true, "還回去的還在");
    assert.deepEqual(U.uploadCancel({ upload: s.upload }), { canceled: true });
    assert.equal(got.bytes.every((b) => b === 0), true, "取消後清成 0");
    assert.throws(() => U.borrow(s.upload), /過期/);
    assert.equal(U.uploadCancel({ upload: s.upload }).canceled, false);
  }
  // 擋下來的：太大、雜湊對不上、段太大、比說的多
  {
    assert.throws(() => U.uploadStart({ size: 32 * 1024 * 1024 + 1, sha256: "0".repeat(64) }), /32 MB.*cli\.ts import/);
    assert.throws(() => U.uploadStart({ size: 5, sha256: "壞" }), /sha256/);
    assert.throws(() => U.uploadStart({ size: "5", sha256: "0".repeat(64) }), /size/, "不把字串當數字");
    const small = Buffer.from("短短的");
    const s = U.uploadStart({ size: small.length, sha256: sha(Buffer.from("別的")) });
    assert.throws(() => U.uploadChunk({ upload: s.upload, offset: 0, b64: Buffer.alloc(small.length + 1).toString("base64") }), /比一開始說的大小還多/);
    assert.throws(() => U.uploadChunk({ upload: s.upload, offset: 0, b64: small.toString("base64") }), /雜湊對不上/);
    assert.throws(() => U.borrow(s.upload), /過期/, "對不上就整個丟掉");
    const big = U.uploadStart({ size: 3 * 1024 * 1024, sha256: "0".repeat(64) });
    assert.throws(() => U.uploadChunk({ upload: big.upload, offset: 0, b64: Buffer.alloc(1024 * 1024 + 1).toString("base64") }), /最多 1 MB/);
    assert.throws(() => U.uploadChunk({ upload: big.upload, offset: null, b64: "AA==" }), /從第 0 個/, "null 不當成 0");
    assert.throws(() => U.uploadChunk({ upload: big.upload, offset: 0, b64: 5 }), /最多 1 MB/);
    U.uploadCancel({});
  }
  // 太久沒動靜就丟掉；有動靜就重新算
  {
    U.setUploadKeep(150);
    const small = Buffer.from("一段話");
    const s = U.uploadStart({ size: small.length + 3, sha256: sha(Buffer.concat([small, Buffer.from("尾")])) });
    await sleep(100);
    U.uploadChunk({ upload: s.upload, offset: 0, b64: small.toString("base64") });
    await sleep(100);
    assert.equal(U.uploadStart({ size: small.length + 3, sha256: sha(Buffer.concat([small, Buffer.from("尾")])) }).received, small.length, "還在");
    await sleep(250);
    assert.throws(() => U.uploadChunk({ upload: s.upload, offset: small.length, b64: Buffer.from("尾").toString("base64") }), /過期/);
    assert.equal(U.uploadStart({ size: 4, sha256: "1".repeat(64) }).received, 0, "過期後可以傳別的");
  }
  console.log("import-upload ok");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
