// 加解密與它的文字格式。純函式，不碰檔案，也不知道鑰匙放在哪裡（那是 vault-store.ts）。
//
//   enil1.<鑰匙編號>.<base64url(12 bytes nonce ‖ 密文 ‖ 16 bytes 驗證碼)>
//
// 錯誤訊息不能帶內容、鑰匙或密碼：它們會進 log。
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, scrypt, type ScryptOptions } from "node:crypto";

/** 每種用途各有一把從主鑰分出來的鑰匙，A 檔的內容搬到 B 檔就解不開。「media」先保留給以後，別拿去用。 */
const PURPOSES = ["archive", "import", "storage", "state"] as const;
export type Purpose = (typeof PURPOSES)[number];

const NONCE = 12;
const TAG = 16;

export const newKey = (): Buffer => randomBytes(32);

/** 鑰匙編號：認得出是哪一把，但推不回鑰匙。 */
export const keyId = (key: Buffer): string => createHash("sha256").update(key).digest("hex").slice(0, 8);

function lock(key: Buffer, aad: string, plain: Buffer): string {
  const nonce = randomBytes(NONCE);
  const c = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG }).setAAD(Buffer.from(aad));
  return Buffer.concat([nonce, c.update(plain), c.final(), c.getAuthTag()]).toString("base64url");
}

/** 解不開就丟錯，不會回傳解到一半的東西。 */
function unlock(key: Buffer, aad: string, text: string): Buffer {
  const data = Buffer.from(text, "base64url");
  // Buffer.from 會略過不合法的字，那樣改了幾個字也看不出來。編回去要一模一樣才算數。
  if (data.length < NONCE + TAG || data.toString("base64url") !== text) throw new Error("內容不完整");
  const d = createDecipheriv("aes-256-gcm", key, data.subarray(0, NONCE), { authTagLength: TAG })
    .setAAD(Buffer.from(aad)).setAuthTag(data.subarray(-TAG));
  const plain = d.update(data.subarray(NONCE, -TAG));
  d.final(); // 驗證不過在這裡丟錯
  return plain;
}

export interface Vault {
  kid: string;
  seal(purpose: Purpose, text: string): string;
  open(purpose: Purpose, sealed: string): string;
}

/** 用一把主鑰加解密。鑰匙只留在函式裡，整個物件印出來也看不到。 */
export function vaultOf(key: Buffer): Vault {
  if (key.length !== 32) throw new Error("鑰匙長度不對");
  const kid = keyId(key);
  const keys = new Map(PURPOSES.map((p) => [p, Buffer.from(hkdfSync("sha256", key, "", `enil1 ${p}`, 32))]));
  const aad = (p: Purpose) => `enil1.${kid}.${p}`;
  return {
    kid,
    seal: (purpose, text) => `enil1.${kid}.${lock(keys.get(purpose)!, aad(purpose), Buffer.from(text))}`,
    open(purpose, sealed) {
      const [, version, id, body] = /^enil(\d+)\.([^.]*)\.(.*)$/s.exec(sealed) ?? [];
      if (version === undefined) throw new Error("不是加密過的內容");
      if (version !== "1") throw new Error(`這是新版的加密格式（enil${version}），請更新 enil`);
      if (id !== kid) throw new Error(`這是用另一把鑰匙加密的（現在的是 ${kid}）`);
      try {
        return unlock(keys.get(purpose)!, aad(purpose), body).toString();
      } catch {
        throw new Error("解不開：內容被改過、不完整，或不是這個用途的");
      }
    },
  };
}

// ------------------------------------------------------------------ 用密碼包住主鑰

export interface Wrapped {
  kdf: { name: "scrypt"; N: number; r: number; p: number; salt: string };
  box: string;
}

/** 全形半形視為一樣，換了輸入法才不會打不開。 */
const normalize = (passphrase: string) => passphrase.normalize("NFKC");

/** 拿到包住的主鑰就能離線猜密碼，太短的不收。 */
export function checkPassphrase(passphrase: string): void {
  const p = normalize(passphrase);
  const length = [...p].length;
  if (length < 12) throw new Error("密碼太短：至少 12 個字");
  if (/^\d+$/.test(p) && length < 20) throw new Error("密碼太短：只用數字的話至少 20 個");
}

const derive = (passphrase: string, { N, r, p, salt }: Wrapped["kdf"]) => new Promise<Buffer>((resolve, reject) => {
  // maxmem 也是上限：檔案裡的參數被改大，會報錯而不是把記憶體吃光。
  const opts: ScryptOptions = { N, r, p, maxmem: 256 * 1024 * 1024 };
  scrypt(normalize(passphrase), Buffer.from(salt, "base64url"), 32, opts, (err, key) => err ? reject(err) : resolve(key));
});
/** kdf 參數與 bind 都綁進驗證，改了任何一個就打不開。 */
const wrapAad = (bind: string, k: Wrapped["kdf"]) => JSON.stringify([bind, k.name, k.N, k.r, k.p, k.salt]);

/** bind 是要一起綁住的其他欄位，解開時要給一樣的。 */
export async function wrapKey(passphrase: string, key: Buffer, bind: string): Promise<Wrapped> {
  checkPassphrase(passphrase);
  const kdf: Wrapped["kdf"] = { name: "scrypt", N: 131072, r: 8, p: 1, salt: randomBytes(16).toString("base64url") };
  return { kdf, box: lock(await derive(passphrase, kdf), wrapAad(bind, kdf), key) };
}

export async function unwrapKey(passphrase: string, w: Wrapped, bind: string): Promise<Buffer> {
  const key = await derive(passphrase, w.kdf);
  try {
    return unlock(key, wrapAad(bind, w.kdf), w.box);
  } catch {
    throw new Error("密碼不對，或檔案被改過");
  }
}
