// 加解密格式的自我檢查：npx tsx vault-format.test.ts

import assert from "node:assert";
import { inspect } from "node:util";
import { checkPassphrase, checkWrapped, suggestPassphrase, keyId, newKey, unwrapKey, vaultOf, wrapKey, type Purpose } from "./vault-format.js";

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
// 格式與參數在計算之前就擋下，不會說成密碼錯，也不會真的去要那麼多記憶體
const bad = (kdf: object) => ({ ...wrapped, kdf: { ...wrapped.kdf, ...kdf } });
for (const [w, why] of [
  [null, /格式不對/], [{ ...wrapped, kdf: undefined }, /格式不對/], [{ ...wrapped, box: wrapped.box.slice(0, -4) }, /格式不對/],
  [bad({ name: "md5" }), /格式不對/], [bad({ salt: "短" }), /格式不對/],
  [bad({ N: 2 ** 16 }), /參數/], [bad({ N: 2 ** 24 }), /參數/], [bad({ N: "131072" }), /格式不對/], [bad({ p: undefined }), /格式不對/], [bad({ salt: [wrapped.kdf.salt] }), /格式不對/], [bad({ r: 1024 }), /參數/], [bad({ p: 1000 }), /參數/],
] as [any, RegExp][]) assert.throws(() => checkWrapped(w), why);
await assert.rejects(unwrapKey(pass, bad({ p: 1000 }), "bind"), /參數/);
for (const short of ["", "一二三四五六七八九十一", "1234567890123456789"]) {
  assert.throws(() => checkPassphrase(short), /太短/);
  await assert.rejects(wrapKey(short, key, "bind"), /太短/);
}
checkPassphrase("一二三四五六七八九十一二");
checkPassphrase("31415926535897932384");
checkPassphrase("abcdefghijab"); // 只有數字才把 9 接 0 算連號
for (const [easy, why] of [
  ["aaaaaaaaaaaaaaa", /同一個字/], ["12345678901234567890", /連號/], ["09876543210987654321", /連號/], ["abcdefghijklmn", /連號/], ["ｎｍｌｋｊｉｈｇｆｅｄｃｂａ", /連號/],
  ["Password-1234", /很多人/], ["correct horse battery staple", /很多人/],
] as const) {
  assert.throws(() => checkPassphrase(easy), why);
  await assert.rejects(wrapKey(easy, key, "bind"), why);
}
assert.throws(() => checkPassphrase(pass, pass + "x"), /不一樣/);
checkPassphrase(pass, "correct 馬電池訂書針"); // 第二次換了輸入法
const suggested = suggestPassphrase();
checkPassphrase(suggested);
assert.notEqual(suggestPassphrase(), suggested);

console.log("ok");
