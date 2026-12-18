// 加解密與它的文字格式。純函式，不碰檔案，也不知道鑰匙放在哪裡（那是 vault-store.ts）。
//
//   enil1.<鑰匙編號>.<base64url(12 bytes nonce ‖ 密文 ‖ 16 bytes 驗證碼)>
//
// 錯誤訊息不能帶內容、鑰匙或密碼：它們會進 log。
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, randomInt, scrypt, type ScryptOptions } from "node:crypto";

/** 每種用途各有一把從主鑰分出來的鑰匙，A 檔的內容搬到 B 檔就解不開。「media」先保留給以後，別拿去用。 */
const PURPOSES = ["archive", "import", "storage", "state", "catchup"] as const;
export type Purpose = (typeof PURPOSES)[number];

const NONCE = 12;
const TAG = 16;

/** 亂數從這裡拿。只有測試會換掉它，好讓同一份內容做出位元組完全一樣的檔來比對。 */
let random: (n: number) => Buffer = randomBytes;
/** 只給測試用：換掉亂數來源，不給就換回來。 */
export const setRandomForTest = (f?: (n: number) => Buffer) => { random = f ?? randomBytes; };

export const newKey = (): Buffer => random(32);

/** 鑰匙編號：認得出是哪一把，但推不回鑰匙。 */
export const keyId = (key: Buffer): string => createHash("sha256").update(key).digest("hex").slice(0, 8);

function lock(key: Buffer, aad: string, plain: Buffer): string {
  const nonce = random(NONCE);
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

/**
 * 格式上就看得出寫到一半的密文：這一版的行，內容短得放不下驗證碼，或不是完整的 base64url。
 * 用哪把鑰匙都解不開，所以不算任何一把的資料。新版的（enil2 以後）看不懂，不當成壞的。
 */
export function tornSeal(row: string): boolean {
  const [, version, id, body] = /^enil(\d+)\.([^.]*)\.(.*)$/s.exec(row) ?? [];
  if (version !== "1") return /^enil1\./.test(row); // 連編號後面的點都沒寫完
  const data = Buffer.from(body, "base64url");
  return !/^[0-9a-f]{8}$/.test(id) || data.length < NONCE + TAG || data.toString("base64url") !== body;
}

/** 換鑰匙（rotate）做到一半：用 now 加密，兩把加密的都解得開。 */
export function vaultsOf(now: Vault, old?: Vault): Vault {
  if (!old) return now;
  return { ...now, open: (purpose, sealed) => (/^enil\d+\.([^.]*)\./.exec(sealed)?.[1] === old.kid ? old : now).open(purpose, sealed) };
}

// ------------------------------------------------------------------ 用密碼包住主鑰

export interface Wrapped {
  kdf: { name: "scrypt"; N: number; r: number; p: number; salt: string };
  box: string;
}

/** 全形半形視為一樣，換了輸入法才不會打不開。 */
const normalize = (passphrase: string) => passphrase.normalize("NFKC");

/** 12 個字以上、到處都有人用的。比的是小寫、去掉空白與符號之後。 */
const COMMON = new Set(("password1234 password12345 password123456 passwordpassword mypassword123 passw0rd1234 p4ssw0rd1234 " +
  "qwertyuiop123 qwertyuiop1234 qwertyuiopasdf qwerty123456 qwerty1234567 1q2w3e4r5t6y 1qaz2wsx3edc 1qaz2wsx3edc4rfv qazwsxedcrfv " +
  "administrator admin1234567 iloveyou1234 letmein12345 welcome12345 changeme1234 abcd12345678 abc123456789 a12345678910 " +
  "correcthorsebatterystaple").split(" "));

/** 拿到包住的主鑰就能離線猜密碼，太短、太好猜的不收。again 是第二次輸入的。 */
export function checkPassphrase(passphrase: string, again = passphrase): void {
  const p = normalize(passphrase);
  const codes = [...p].map((c) => c.codePointAt(0)!);
  if (codes.length < 12) throw new Error("密碼太短：至少 12 個字");
  const digitsOnly = /^\d+$/.test(p);
  if (digitsOnly && codes.length < 20) throw new Error("密碼太短：只用數字的話至少 20 個");
  if (codes.every((c) => c === codes[0])) throw new Error("密碼太好猜：全部是同一個字");
  // 全是數字時，9 後面接 0 也算連號
  const run = (step: number) => codes.every((c, i) => !i || c - codes[i - 1] === step || (digitsOnly && c - codes[i - 1] === -9 * step));
  if (run(1) || run(-1)) throw new Error("密碼太好猜：是連號");
  if (COMMON.has(p.toLowerCase().replace(/[^\p{L}\p{N}]/gu, ""))) throw new Error("密碼太好猜：很多人用這一組");
  if (normalize(again) !== p) throw new Error("兩次輸入的密碼不一樣");
}

/** 幫人產生一組：20 個字，去掉容易看錯的（0/o、1/l/i），約 99 bits。 */
export function suggestPassphrase(): string {
  const chars = "abcdefghjkmnpqrstuvwxyz23456789";
  return Array.from({ length: 4 }, () => Array.from({ length: 5 }, () => chars[randomInt(chars.length)]).join("")).join("-");
}

/**
 * 算之前先看格式與參數：檔案可能壞掉，或被人改大來吃光記憶體、拖垮機器。vault.json 與備份檔共用。
 * 只收這一版會寫出來的參數，記憶體用量因此固定。以後要調高，這裡要連舊的值一起收。
 */
export function checkWrapped(w: unknown): asserts w is Wrapped {
  const { kdf, box } = (w ?? {}) as Partial<Wrapped>;
  const text = (v: unknown, length: number) => typeof v === "string" && v.length === length && /^[\w-]+$/.test(v);
  if (kdf?.name !== "scrypt" || ![kdf.N, kdf.r, kdf.p].every(Number.isInteger) || !text(kdf.salt, 22) || !text(box, 80)) {
    throw new Error("檔案壞了：格式不對，或內容不完整");
  }
  if (kdf.N !== SCRYPT.N || kdf.r !== SCRYPT.r || kdf.p !== SCRYPT.p) {
    throw new Error("密碼的計算參數不在允許範圍：檔案被改過，或要更新 enil");
  }
}

/** 約 128 MB 記憶體、0.3 秒。 */
const SCRYPT = { N: 2 ** 17, r: 8, p: 1 };

const derive = (passphrase: string, { N, r, p, salt }: Wrapped["kdf"]) => new Promise<Buffer>((resolve, reject) => {
  const opts: ScryptOptions = { N, r, p, maxmem: 256 * 1024 * 1024 }; // 預設只有 32 MB，不夠用
  scrypt(normalize(passphrase), Buffer.from(salt, "base64url"), 32, opts, (err, key) => err ? reject(err) : resolve(key));
});
/** kdf 參數與 bind 都綁進驗證，改了任何一個就打不開。 */
const wrapAad = (bind: string, k: Wrapped["kdf"]) => JSON.stringify([bind, k.name, k.N, k.r, k.p, k.salt]);

/** bind 是要一起綁住的其他欄位，解開時要給一樣的。 */
export async function wrapKey(passphrase: string, key: Buffer, bind: string): Promise<Wrapped> {
  checkPassphrase(passphrase);
  const kdf: Wrapped["kdf"] = { name: "scrypt", ...SCRYPT, salt: random(16).toString("base64url") };
  return { kdf, box: lock(await derive(passphrase, kdf), wrapAad(bind, kdf), key) };
}

export async function unwrapKey(passphrase: string, w: Wrapped, bind: string): Promise<Buffer> {
  checkWrapped(w);
  const key = await derive(passphrase, w.kdf);
  try {
    return unlock(key, wrapAad(bind, w.kdf), w.box);
  } catch {
    throw new Error("密碼不對，或檔案被改過");
  }
}
