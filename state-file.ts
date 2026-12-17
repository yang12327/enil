// state.json 與還沒讀的 VIP 提醒怎麼放到硬碟上。
//
// 沒開加密：全部在 state.json。
// 開著：硬碟上不留內容。Linux 把真正的檔案放在記憶體，state.json 是指過去的捷徑，讀的程式不用改；
// 沒有記憶體檔案系統的就只留外殼（心跳、登入狀態、未讀數）。VIP 提醒另外加密存在 state.enc，重開機後讀得回來。
import { readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { replaceFile, STATE_DIR, STATE_FILE } from "./paths.js";
import { memoryFile, openText, seal, vaultState } from "./vault.js";
import { VaultError } from "./vault-store.js";

export const VIP_FILE = join(STATE_DIR, "state.enc");
const HIDDEN = "內容已加密，請改用 cli.ts state";

/** 先寫暫存再 rename：讀的人不會看到寫到一半的檔案。flush：等真的寫進硬碟。 */
export function putFile(file: string, text: string, flush = false): void {
  const tmp = `${file}.tmp`;
  rmSync(tmp, { force: true }); // 上次中斷留下的可能權限比較寬，或是捷徑
  writeFileSync(tmp, text, { mode: 0o600, flush });
  replaceFile(tmp, file);
}

/** 硬碟上的 state.json 是不是只有外殼。是的話看它的人拿不到 VIP 提醒的內容。 */
export const stateHidden = (): boolean => vaultState().status !== "off" && !memoryFile("state.json");

interface Snapshot {
  me: { mid: string; displayName: string } | null;
  chats: { name: string; lastText: string; lastFrom: string }[];
  vip: object[];
  missing: { name: string }[];
}

export function writeStateFile(state: Snapshot): void {
  const vault = vaultState();
  if (vault.status === "off") return putFile(STATE_FILE, JSON.stringify(state, null, 2));
  const file = memoryFile("state.json");
  if (file) {
    putFile(file, JSON.stringify({ ...state, vault }, null, 2));
    // 每次都換一次捷徑：監看 state.json 的程式才知道有變
    const tmp = `${STATE_FILE}.tmp`;
    rmSync(tmp, { force: true });
    symlinkSync(file, tmp);
    return renameSync(tmp, STATE_FILE);
  }
  putFile(STATE_FILE, JSON.stringify({
    ...state,
    me: state.me && { ...state.me, displayName: HIDDEN },
    chats: state.chats.map((c) => ({ ...c, name: HIDDEN, lastText: HIDDEN, lastFrom: HIDDEN })),
    vip: state.vip.map((a) => ({ ...a, name: HIDDEN, from: HIDDEN, text: HIDDEN })),
    missing: state.missing.map((m) => ({ ...m, name: HIDDEN })),
    vault,
  }, null, 2));
}

let savedVip: string | undefined;

/** 開著加密時，把還沒讀的提醒存起來。沒變就不寫。 */
export function saveVip(vip: object[]): void {
  if (vaultState().status === "off") return;
  const text = JSON.stringify(vip);
  if (text === savedVip) return;
  putFile(VIP_FILE, seal("state", text));
  savedVip = text;
}

let warned = false;

/**
 * 上一次還沒讀的提醒。拿到鑰匙之後才能叫。undefined＝暫時讀不到，晚點再試，這之前不能 saveVip()，會蓋掉原檔。
 * 內容壞掉、解不開的再試也一樣：原檔改名留著，當成沒有。
 */
export function loadVip(): any[] | undefined {
  if (vaultState().status === "off") {
    try {
      const { vip } = JSON.parse(readFileSync(STATE_FILE, "utf8"));
      return Array.isArray(vip) ? vip : [];
    } catch {
      return []; // 第一次跑，或檔案壞了
    }
  }
  try {
    const sealed = readFileSync(VIP_FILE, "utf8");
    try {
      const vip = JSON.parse(openText("state", sealed));
      if (!Array.isArray(vip)) throw new Error("格式不對");
      return vip;
    } catch (err) {
      if (err instanceof VaultError) throw err;
      const aside = `${VIP_FILE}.bad-${Date.now()}`;
      renameSync(VIP_FILE, aside);
      console.warn(`⚠️  上次還沒讀的提醒打不開，原檔留在 ${aside}：`, (err as Error).message);
      return [];
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    if (!warned) console.warn("⚠️  上次還沒讀的提醒暫時讀不到，會再試：", (err as Error).message);
    warned = true;
    return undefined;
  }
}
