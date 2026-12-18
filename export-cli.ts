// cli.ts 的 export／backup／restore。內容跟 daemon 要，檔案在這裡寫：寫到哪裡由這台電腦的人決定。
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve as absolute } from "node:path";
import { parseArgs } from "node:util";
import { backupHeadOf, fileNameOf, makeBackup, readBackup, toLineTxt } from "./export.js";
import type { Msg } from "./line.js";
import { expandHome } from "./paths.js";
import { checkPassphrase } from "./vault-format.js";

export const EXPORT_USAGE =
  "  export <chat> <檔案.txt> | export --all <資料夾>（官方格式的 txt，沒有加密）\n" +
  "  backup <chat> <檔案.enilbackup> | backup --all <檔案.enilbackup> [--no-password [--yes]]（完整備份，建議設密碼）\n" +
  "  restore <檔案.enilbackup> [--yes]（還原成匯入的批次，沒有 --yes 只預覽）";

/** 跟 daemon 講一句話。 */
type Ask = (req: object) => Promise<{ ok: boolean; data?: any; error?: string; missingImports?: { import: string; error: string }[] }>;
/** 在終端機問人。hidden：不顯示打的字。只有真的要問的時候才叫，沒有終端機時由它丟錯。 */
type Prompt = (question: string, hidden?: boolean) => Promise<string>;

export const NOT_INCLUDED = "備份不含：登入憑證、E2EE 私鑰、加密鑰匙、照片影片的原檔。";
const PLAIN = "⚠️  這是沒有加密的檔案，任何拿到它的人都看得到對話內容。用完請自己刪掉或收好。";

/** 新建一個檔並整份寫完，已經有就不蓋掉。寫失敗只刪自己剛建的這個。只有自己讀得到。 */
function writeNew(file: string, text: string): void {
  const fd = openSync(file, "wx", 0o600);
  try { writeFileSync(fd, text); } catch (err) {
    closeSync(fd);
    rmSync(file, { force: true });
    throw err;
  }
  closeSync(fd);
}

/** 檔案的開頭一段。備份可能很大，看檔頭不用整份讀。 */
function headOfFile(file: string, bytes = 64 * 1024): string {
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(bytes);
    return buf.subarray(0, readSync(fd, buf, 0, bytes, 0)).toString("utf8");
  } finally { closeSync(fd); }
}

async function data(ask: Ask, req: object): Promise<any> {
  const res = await ask(req);
  if (!res.ok) throw new Error(res.error);
  for (const m of res.missingImports ?? []) console.error(`少了匯入的 ${m.import}：${m.error}`);
  return res.data;
}

/** 回傳 exit code。訊息寫到 stderr，結果（JSON）寫到 stdout。 */
export async function runExportCommand(cmd: "export" | "backup" | "restore", rest: string[], ask: Ask, prompt: Prompt): Promise<number> {
  let o: Record<string, any>, pos: string[];
  try {
    ({ values: o, positionals: pos } = parseArgs({
      args: rest, allowPositionals: true,
      options: { all: { type: "boolean" }, "no-password": { type: "boolean" }, yes: { type: "boolean" } },
    }) as { values: Record<string, any>; positionals: string[] });
  } catch (err) {
    console.error(`${(err as Error).message}\n用法：\n${EXPORT_USAGE}`);
    return 2;
  }
  const want = cmd === "restore" ? 1 : o.all ? 1 : 2;
  if (pos.length !== want || (cmd === "restore" && o.all)) {
    console.error(`用法：\n${EXPORT_USAGE}`);
    return 2;
  }
  const chat = cmd !== "restore" && !o.all ? pos[0] : undefined;
  const target = absolute(expandHome(pos.at(-1)!));

  if (cmd === "export") {
    const { chats, unreadable }: { chats: { mid: string; name: string; direct: boolean; messages: Msg[] }[]; unreadable?: number } = await data(ask, { cmd: "exportTxt", chat });
    // 讀不到的先講：不然整份都讀不到時，看起來會像是從來沒存過
    const warnUnreadable = () => unreadable && console.error(`⚠️  存檔有 ${unreadable} 行讀不到（解不開或壞了，看不出是哪個聊天室的），匯出的檔裡沒有那幾行`);
    if (!chats.length) {
      warnUnreadable();
      throw new Error(unreadable ? "讀得到的訊息裡沒有可以匯出的" : chat ? "這個聊天室沒有存過的訊息" : "沒有存過的訊息");
    }
    console.error(PLAIN);
    let result: object;
    if (chat) {
      writeNew(target, toLineTxt(chats[0].name, chats[0].direct, chats[0].messages));
      result = { file: target, total: chats[0].messages.length };
    } else {
      mkdirSync(target, { recursive: true });
      if (readdirSync(target).length) throw new Error("資料夾裡已經有東西了，換一個空的資料夾");
      const used = new Set<string>();
      const files = chats.map((c) => {
        let name = fileNameOf(c.name);
        for (let n = 2; used.has(name.toLowerCase()); n++) name = fileNameOf(c.name, n);
        used.add(name.toLowerCase());
        writeNew(join(target, name), toLineTxt(c.name, c.direct, c.messages));
        return { chat: c.mid, file: name, total: c.messages.length };
      });
      result = { folder: target, files };
    }
    console.log(JSON.stringify({ ...result, unreadable }, null, 2));
    if (unreadable) {
      warnUnreadable();
      return 1;
    }
    return 0;
  }

  if (cmd === "backup") {
    if (existsSync(target)) throw new Error("那個位置已經有檔案了，換一個名字");
    console.error(NOT_INCLUDED);
    let passphrase: string | undefined;
    if (o["no-password"]) {
      if (!o.yes) {
        const sure = await prompt("不設密碼的備份沒有加密，任何拿到檔案的人都看得到對話。確定不設的話輸入 yes：");
        if (sure.trim().toLowerCase() !== "yes") { console.error("已取消，什麼都沒寫"); return 1; }
      }
    } else {
      passphrase = await prompt("備份密碼（至少 12 個字，還原時要用，忘了就打不開）：", true);
      checkPassphrase(passphrase, await prompt("再輸入一次：", true));
    }
    const { meta, content } = await data(ask, { cmd: "exportBackup", chat });
    const text = await makeBackup(meta, content, passphrase); // 跟網頁下載的是同一段
    if (!passphrase) console.error(PLAIN);
    writeNew(target, text);
    try {
      const back = await readBackup(readFileSync(target, "utf8"), passphrase); // 寫進去的要讀得回來
      console.log(JSON.stringify({ file: target, total: back.total, encrypted: Boolean(passphrase) }, null, 2));
    } catch (err) {
      rmSync(target, { force: true });
      throw new Error(`寫好的備份讀不回來，已經刪掉：${(err as Error).message}`);
    }
    return 0;
  }

  // restore：先看有沒有密碼，有就問；檔案由 daemon 讀，整份核對過才寫
  const head = backupHeadOf(headOfFile(target));
  const passphrase = head.key ? await prompt("備份密碼：", true) : undefined;
  const result = await data(ask, { cmd: "importBackup", path: target, passphrase, preview: !o.yes });
  console.log(JSON.stringify(result, null, 2));
  if (!o.yes) {
    console.error("\n沒有 --yes，什麼都還沒寫。確認上面的數量無誤再加 --yes。還原後可以用 import-remove 撤回。");
    return 2;
  }
  return 0;
}
