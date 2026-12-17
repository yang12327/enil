// 憑證檔（refreshToken、E2EE 私鑰）。取代 linejs 的 FileStorage，它有三個會咬人的地方：
//   1. writeFile 原地覆寫：rotate 寫到一半掛掉 → 留下半截或空檔 → 只能重掃 QR
//   2. 寫入錯誤丟給 resolve 吞掉，讀檔失敗當成 {}：憑證沒了也不會有任何錯誤
//   3. 權限跟 umask 走，實際看到 0644
// 這裡資料放記憶體、寫入是「暫存檔 → fsync → rename」，權限固定 0600，壞檔直接丟錯不蓋掉。
// 開著加密時整個檔案是一段密文（vault.ts）。這個檔在 import 時就建立，那時還沒有鑰匙，所以密文等到第一次用才解開。
// 建立時讀一次（壞檔馬上報），第一次用到時再讀一次：daemon 建立它時還沒占到 socket，
// 開關加密的指令可能剛好把檔案換掉。之後同一時間只有一個 process 持有 session（見 CLAUDE.md），不必再讀。
import { chmodSync, closeSync, existsSync, fsyncSync, openSync, readFileSync, writeSync } from "node:fs";
import { BaseStorage, type Storage } from "@evex/linejs/storage";
import { replaceFile } from "./paths.js";
import { isSealed, openText, seal } from "./vault.js";
import { VaultError } from "./vault-store.js";

type Data = Record<Storage["Key"], Storage["Value"]>;

export class SafeFileStorage extends BaseStorage {
  #loaded: Data = {};
  /** 還沒解開的密文 */
  #sealed?: string;

  #fresh = false;

  constructor(private path: string) {
    super();
    this.#read();
  }

  #read() {
    [this.#loaded, this.#sealed] = [{}, undefined]; // 檔案不見了就是沒有，不能留著上次讀到的
    if (!existsSync(this.path)) return;
    // 壞檔不能當成空的：那等於默默丟掉憑證，下一次寫入還會把殘骸蓋掉。
    const text = readFileSync(this.path, "utf8");
    if (isSealed(text)) this.#sealed = text;
    else this.#loaded = JSON.parse(text || "{}");
    chmodSync(this.path, 0o600);
  }

  /** 解不開就丟錯，不能當成空的。 */
  get #data(): Data {
    if (!this.#fresh) {
      this.#read();
      this.#fresh = true;
    }
    if (this.#sealed !== undefined) {
      try {
        this.#loaded = JSON.parse(openText("storage", this.#sealed));
      } catch (err) {
        throw err instanceof VaultError ? err : new VaultError("locked", `登入憑證（storage.json）打不開：${(err as Error).message}。原檔沒有動。要改成重新登入，請停掉 daemon、把這個檔移走、重新啟動，再按登入`);
      }
      this.#sealed = undefined;
    }
    return this.#loaded;
  }

  #flush() {
    const text = seal("storage", JSON.stringify(this.#data)); // 鎖著就在這裡丟錯，檔案不動
    const tmp = `${this.path}.tmp`;
    const fd = openSync(tmp, "w", 0o600);
    try {
      writeSync(fd, text);
      fsyncSync(fd); // 不 fsync 的話，斷電後 rename 可能指到還沒落地的空檔
    } finally {
      closeSync(fd);
    }
    replaceFile(tmp, this.path);
  }

  async get(key: Storage["Key"]) { return this.#data[key]; }
  async getAll() { return { ...this.#data }; }
  async set(key: Storage["Key"], value: Storage["Value"]) { this.#data[key] = value; this.#flush(); }
  async delete(key: Storage["Key"]) { delete this.#data[key]; this.#flush(); }
  async clear() { void this.#data; this.#loaded = {}; this.#flush(); } // 解不開的不能清掉
  async migrate(storage: BaseStorage) {
    for (const [k, v] of Object.entries(this.#data)) await storage.set(k, v);
  }
}
