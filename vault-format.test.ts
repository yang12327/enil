// 加解密格式的自我檢查：npx tsx vault-format.test.ts

import assert from "node:assert";
import { inspect } from "node:util";
import { checkPassphrase, keyId, newKey, unwrapKey, vaultOf, wrapKey, type Purpose } from "./vault-format.js";

const key = newKey();
const vault = vaultOf(key);
const text = "測試內容 🔑\n第二行";
const purposes: Purpose[] = ["archive", "import", "storage", "state"];

const sealed = vault.seal("archive", text);
assert.match(sealed, new RegExp(`^enil1\\.${keyId(key)}\\.[\\w-]+$`));
assert.equal(vault.open("archive", sealed), text);
assert.equal(vaultOf(key).open("archive", sealed), text); // 同一把鑰匙重新建立也解得開
assert.notEqual(vault.seal("archive", text), sealed); // 每次的 nonce 都不同
assert.equal(vault.open("state", vault.seal("state", "")), "");

/** 丟錯，而且訊息裡沒有原文、鑰匙 */
const refuses = (run: () => unknown, why: RegExp) => assert.throws(run, (err: Error) => {
  assert.match(err.message, why);
  for (const secret of [text, "測試內容", key.toString("base64"), key.toString("hex")]) assert(!inspect(err).includes(secret));
  return true;
});

// 改任何一個字、截斷在任何位置、後面多東西
for (let i = 0; i < sealed.length; i++) {
  const c = sealed[i] === "A" ? "B" : "A";
  refuses(() => vault.open("archive", sealed.slice(0, i) + c + sealed.slice(i + 1)), /./);
  refuses(() => vault.open("archive", sealed.slice(0, i)), /./);
}
for (const extra of ["A", "=", "!", "\n", " "]) refuses(() => vault.open("archive", sealed + extra), /解不開/);

refuses(() => vaultOf(newKey()).open("archive", sealed), /另一把鑰匙/);
// 就算把鑰匙編號改成自己的，一樣解不開
const other = vaultOf(newKey());
refuses(() => other.open("archive", sealed.replace(vault.kid, other.kid)), /解不開/);
refuses(() => vault.open("archive", sealed.replace("enil1", "enil2")), /請更新 enil/);
refuses(() => vault.open("archive", `{"text":"明文"}`), /不是加密過的/);

// 用途不同不能互相解開
for (const from of purposes) {
  for (const to of purposes) {
    if (from === to) assert.equal(vault.open(to, vault.seal(from, text)), text);
    else refuses(() => vault.open(to, vault.seal(from, text)), /解不開/);
  }
}
assert.throws(() => vaultOf(Buffer.alloc(16)), /長度/);
assert(!inspect(vault, { depth: 9, showHidden: true }).includes("Buffer")); // 印出來看不到鑰匙

// 用密碼包住主鑰
const pass = "ｃｏｒｒｅｃｔ 馬電池訂書針";
const wrapped = await wrapKey(pass, key, "bind");
assert.deepEqual(await unwrapKey(pass, wrapped, "bind"), key);
assert.deepEqual(await unwrapKey("correct 馬電池訂書針", wrapped, "bind"), key); // 全形半形一樣
for (const secret of [pass, "correct", key.toString("base64url")]) assert(!JSON.stringify(wrapped).includes(secret));
await assert.rejects(unwrapKey(pass + "x", wrapped, "bind"), /密碼不對/);
await assert.rejects(unwrapKey(pass, wrapped, "別的"), /密碼不對/);
await assert.rejects(unwrapKey(pass, { ...wrapped, box: wrapped.box.slice(0, -4) }, "bind"), /密碼不對/);
await assert.rejects(unwrapKey(pass, { ...wrapped, kdf: { ...wrapped.kdf, N: 65536 } }, "bind"), /密碼不對/);
await assert.rejects(unwrapKey(pass, { ...wrapped, kdf: { ...wrapped.kdf, N: 2 ** 24 } }, "bind")); // 記憶體有上限
for (const short of ["", "一二三四五六七八九十一", "1234567890123456789"]) {
  assert.throws(() => checkPassphrase(short), /太短/);
  await assert.rejects(wrapKey(short, key, "bind"), /太短/);
}
checkPassphrase("一二三四五六七八九十一二");
checkPassphrase("12345678901234567890");

console.log("ok");
