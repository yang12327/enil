// LINE CLI：跟 daemon 講話，一次一個指令，吐 JSON 到 stdout。
// 沒有登入成本 —— session 在 daemon 手上，這裡只是連 unix socket。
//
//   npx tsx cli.ts chats [limit] [關鍵字]        關鍵字篩選聊天室名稱
//   npx tsx cli.ts read <chat> [count] [--read]  --read 順便標成已讀
//   npx tsx cli.ts download <messageId> [--full] 下載媒體，回傳本機路徑
//   npx tsx cli.ts send <chat> <text...>
//   npx tsx cli.ts sendfile <chat> <path>
//   npx tsx cli.ts broadcast <名單檔> <text...> [--tag N] [--delay 秒] [--dry-run] [--yes]
//   npx tsx cli.ts search <詞...> [--chat <mid>] [--limit N]   搜尋存檔，新到舊
//   npx tsx cli.ts archive [--chat <mid>] [--since 時間] [--follow | --imported]  存檔原樣輸出，一行一則
//   npx tsx cli.ts import <檔案> [--yes] …        匯入官方 LINE 匯出的 txt，沒有 --yes 只預覽
//   npx tsx cli.ts export <chat> <檔案> | --all <資料夾>   匯出成官方格式的 txt（沒有加密）
//   npx tsx cli.ts backup <chat> <檔案> | --all <檔案>     完整備份 .enilbackup，建議設密碼
//   npx tsx cli.ts restore <檔案> [--yes]         從完整備份還原，沒有 --yes 只預覽
//   npx tsx cli.ts login                          沒有快取憑證時觸發 QR 登入
//   npx tsx cli.ts state
//
// 成功 exit 0 並印出 JSON；失敗 exit 1 並印出 {"ok":false,"error":...}
// ENIL_READONLY=1 時，會送出或標已讀的指令 exit 3（見下面 readonlyBlocked）
import { connect } from "node:net";
import { resolve as absolute } from "node:path";
import { parseArgs } from "node:util";
import { readArchive, unreadableLines } from "./archive.js";
import { importedLines, missingImports, withImports } from "./imports.js";
import { expandHome, SOCK } from "./paths.js";
import { runBroadcast } from "./broadcast.js";
import { EXPORT_USAGE, runExportCommand } from "./export-cli.js";
import { ask as askHuman } from "./prompt.js";
import { archiveFrom, searchArchive } from "./search.js";
import { openVault } from "./vault.js";

class DaemonDown extends Error {
  constructor() { super("daemon 沒在跑（npm run daemon）"); }
}
const connError = (e: NodeJS.ErrnoException) =>
  e.code === "ENOENT" || e.code === "ECONNREFUSED" ? new DaemonDown() : e;

function ask(req: unknown): Promise<any> {
  return new Promise((resolve, reject) => {
    const sock = connect(SOCK).setEncoding("utf8"); // 一個中文字可能被切在兩段裡
    let buf = "";
    sock.on("connect", () => sock.write(JSON.stringify(req) + "\n"));
    sock.on("data", (chunk) => {
      buf += chunk;
      if (!chunk.includes("\n")) return; // 只看新來的這段：整份存檔很大，每段都從頭找會很慢
      sock.destroy();
      try { resolve(JSON.parse(buf.slice(0, buf.indexOf("\n")))); } catch (e) { reject(e); }
    });
    sock.on("error", (e) => reject(connError(e)));
    sock.on("close", () => reject(new Error("跟 daemon 的連線斷了，沒收到完整的回應"))); // 已經收完的話這行沒作用
  });
}

/** 匯入的有幾批讀不了：結果照給，但要講少了哪一批。 */
const warnMissing = (missing: { import: string; error: string }[] = []) => {
  for (const m of missing) console.error(`少了匯入的 ${m.import}：${m.error}`);
};

const printLines = (lines: readonly string[]) => { if (lines.length) process.stdout.write(lines.join("\n") + "\n"); };

/** 有幾行解不開：其他的照給，但要講出來，而且失敗代碼不是 0，接著處理的程式才知道少了東西。 */
const warnUnreadable = ({ unreadable }: { unreadable?: number }) => {
  if (!unreadable) return;
  console.error(`⚠️  存檔有 ${unreadable} 行加密過但解不開，結果裡沒有那幾行`);
  process.exitCode = 1;
};

/** archive --follow：一直印到連線斷掉（丟錯）。 */
function follow(req: unknown): Promise<never> {
  return new Promise((_, reject) => {
    const sock = connect(SOCK).setEncoding("utf8");
    let buf = "";
    sock.on("connect", () => sock.write(JSON.stringify(req) + "\n"));
    sock.on("data", (chunk) => {
      const [head, ...more] = String(chunk).split("\n");
      buf += head;
      for (const next of more) {
        const res = JSON.parse(buf);
        buf = next;
        if (res.event) printLines([res.data]);
        else if (res.ok) { warnUnreadable(res.data); printLines(res.data.lines); }
        else { sock.destroy(); reject(new Error(res.error)); return; }
      }
    });
    sock.on("error", (e) => reject(connError(e)));
    sock.on("close", () => reject(new Error("跟 daemon 的連線斷了，重跑時用 --since 補中間的")));
  });
}

const argv = process.argv.slice(2);
const [cmd, ...rest] = argv;
const flags = new Set(rest.filter((a) => a.startsWith("--")));
const args = rest.filter((a) => !a.startsWith("--"));

const USAGE = "用法：\n" +
  "  chats [limit] [關鍵字]\n" +
  "  read <chat> [count] [--read]\n" +
  "  download <messageId> [--full]\n" +
  "  send <chat> <text...>\n" +
  "  sendfile <chat> <path>\n" +
  "  broadcast <名單檔> <text...> [--tag 名稱] [--delay 秒] [--dry-run] [--yes]\n" +
  "  search <詞...> [--chat mid] [--limit 筆數]\n" +
  "  archive [--chat mid] [--since 毫秒或 ISO 時間] [--follow | --imported]（--imported 連匯入的一起）\n" +
  "  import <檔案> [--chat mid | --separate] [--me 名字] [--person 名字=mid]… [--name 名字]…\n" +
  "         [--date-order mdy|dmy] [--shift-hours=N] [--again] [--yes]（沒有 --yes 只預覽）\n" +
  "  imports              （匯入紀錄）\n" +
  "  import-remove | import-restore | import-delete <id>（撤回、放回來、刪掉已撤回的）\n" +
  "  import-edit <id> [--chat mid | --separate] [--me 名字] [--person 名字=mid]… [--yes]（改對應，沒有 --yes 只預覽）\n" +
  "  importedchats        （另外放的聊天室，只能看）\n" +
  EXPORT_USAGE + "\n" +
  "  squares              （加入的 OpenChat，不在 chats 裡）\n" +
  "  squarechats          （社群裡的聊天室，m 開頭）\n" +
  "  squareread <squareChatMid> [count] [before]（以存檔為主，可往前翻）\n" +
  "  login                （沒有快取憑證時，觸發 QR 登入）\n" +
  "  settings             （帳號設定，唯讀；notificationDisabledWithSub 看手機通知）\n" +
  "  set-notify-with-sub <true|false>（設 notificationDisabledWithSub；false＝手機照樣通知）\n" +
  "  state";

// ENIL_READONLY=1：交給 agent 用時的護欄。擋掉所有別人看得到的動作 —— 送出、群發、
// 標已讀（對方會看到「已讀」）、QR 登入（會把另一台機器踢掉）、改帳號設定。broadcast --dry-run 只預覽，放行。
// ponytail: 只擋 CLI。daemon 還要服務 TUI，直接連 socket 就繞得過；要真的鎖得改成 daemon 端的權限。
const readonlyBlocked = process.env.ENIL_READONLY === "1" && (
  ["send", "sendfile", "login", "set-notify-with-sub"].includes(cmd) ||
  (cmd === "broadcast" && !rest.includes("--dry-run")) ||
  (cmd === "read" && flags.has("--read"))
);
if (readonlyBlocked) {
  console.log(JSON.stringify({ ok: false, error: `ENIL_READONLY=1：不允許 ${cmd}${flags.has("--read") ? " --read" : ""}` }));
  process.exitCode = 3;
}

// broadcast 不是「一個請求一個回應」，所以走自己的路，也自己解析帶值的旗標
// （--tag X / --delay X）—— 下面那組 args/flags 只認得沒有值的 --x。
if (cmd === "broadcast" && !readonlyBlocked) {
  const valued = new Set(["--tag", "--delay"]);
  const optOf = (name: string) => {
    const i = rest.indexOf(`--${name}`);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  const pos: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    if (valued.has(rest[i])) { i++; continue; }   // 跳過旗標與它的值
    if (rest[i].startsWith("--")) continue;
    pos.push(rest[i]);
  }
  const [listFile, ...textParts] = pos;
  const text = textParts.join(" ");
  if (!listFile || !text) {
    console.error("用法：broadcast <名單檔> <text...> [--tag 名稱] [--delay 秒] [--dry-run] [--yes]");
    process.exitCode = 2;
  } else {
    try {
      process.exitCode = await runBroadcast(ask, {
        listFile,
        text,
        tag: optOf("tag") ?? "",
        delayMs: Number(optOf("delay") ?? 3) * 1000,
        dryRun: flags.has("--dry-run"),
        yes: flags.has("--yes"),
      });
    } catch (err) {
      console.error((err as Error).message);
      process.exitCode = 1;
    }
  }
}

// 匯出、備份、還原：只有要問密碼或 yes 的時候才需要終端機，參數都給齊了就照常跑。
const onExport = cmd === "export" || cmd === "backup" || cmd === "restore";
if (onExport) {
  try {
    process.exitCode = await runExportCommand(cmd, rest, ask, (q, hidden) => {
      if (!process.stdin.isTTY) throw new Error("這一步要有人打密碼或確認，請在終端機裡跑");
      return askHuman(q, hidden, process.stderr);
    });
  } catch (err) {
    console.error((err as Error).message);
    process.exitCode = 1;
  }
}

// 這兩個讀的是存檔，登不登入都能用；daemon 沒開就自己讀檔。archive 的 stdout 只放存檔的內容，錯誤走 stderr ——
// 後面通常接 jq，錯誤混進去會被篩掉，看起來就像「沒有」。
const onArchive = cmd === "search" || cmd === "archive";
if (onArchive) {
  // 接 head 之類的，拿夠了就會先關掉：安靜結束，不是錯誤。
  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EPIPE") process.exit();
    throw err;
  });
  let opts: { chat?: string; limit?: string; since?: string; follow?: boolean; imported?: boolean } = {};
  let words: string[] = [];
  let since: number | undefined;
  let usageError = "";
  try {
    const text = { type: "string" } as const;
    ({ values: opts, positionals: words } = parseArgs({
      args: rest,
      allowPositionals: cmd === "search",
      options: cmd === "search" ? { chat: text, limit: text } : { chat: text, since: text, follow: { type: "boolean" }, imported: { type: "boolean" } },
    }));
    if (opts.since !== undefined) since = /^\d+$/.test(opts.since) ? Number(opts.since) : Date.parse(opts.since);
    if (Number.isNaN(since)) usageError = `看不懂的時間：${opts.since}`;
    if (opts.follow && opts.imported) usageError = "--follow 不含匯入的";
    if (cmd === "search" && !words.length) usageError = "要給搜尋的詞";
    if (opts.limit !== undefined && !/^\d+$/.test(opts.limit)) usageError = `--limit 要是數字：${opts.limit}`;
  } catch (err) {
    usageError = (err as Error).message;
  }
  const { chat, imported } = opts;
  const limit = opts.limit === undefined ? undefined : Number(opts.limit);
  const query = words.join(" ");
  /** daemon 在就問它，沒在跑才自己拿鑰匙、自己讀。拿不到鑰匙就報錯，不能印出空的。 */
  const askOr = async (req: unknown, local: () => object): Promise<any> => {
    const res = await ask(req).catch(async (err) => {
      if (!(err instanceof DaemonDown)) throw err;
      let locked = await openVault();
      if (locked?.code === "need-passphrase" && process.stdin.isTTY) {
        locked = await openVault({ passphrase: await askHuman("開機密碼：", true, process.stderr), remember: false });
      }
      if (locked) throw new Error(`存檔讀不了：${locked.message}`);
      return { ok: true, data: { ...local(), unreadable: unreadableLines() || undefined }, missingImports: cmd === "search" || imported ? missingImports(chat) : [] };
    });
    if (!res.ok) throw new Error(res.error);
    warnUnreadable(res.data);
    warnMissing(res.missingImports);
    return res.data;
  };
  try {
    if (usageError) {
      console.error(`${usageError}\n${USAGE}`);
      process.exitCode = 2;
    } else if (cmd === "search") {
      const found = await askOr({ cmd, query, chat, limit }, () => searchArchive(withImports(readArchive(), chat), query, chat, limit));
      console.log(JSON.stringify(found, null, 2));
    } else if (opts.follow) {
      await follow({ cmd, chat, since, follow: true });
    } else {
      printLines((await askOr({ cmd, chat, since, imported }, () => {
        const lines = readArchive();
        return { lines: [...archiveFrom(lines, chat, since), ...(imported ? importedLines(lines, chat, since) : [])] };
      })).lines);
    }
  } catch (err) {
    const message = (err as Error).message;
    if (cmd === "search") console.log(JSON.stringify({ ok: false, error: message }));
    else console.error(message);
    process.exitCode = 1;
  }
}

/** import 與 import-edit 的參數。看不懂就說明原因，回 undefined（後面會印用法）。 */
function importReq(): object | undefined {
  try {
    const text = { type: "string" } as const, list = { type: "string", multiple: true } as const, yes = { type: "boolean" } as const;
    const mapping = { chat: text, separate: yes, me: text, person: list };
    const { values: o, positionals: [target, ...extra] } = parseArgs({
      args: rest, allowPositionals: true,
      options: cmd === "import-edit" ? { ...mapping, yes } : { ...mapping, name: list, "date-order": text, "shift-hours": text, again: yes, yes },
    }) as { values: Record<string, any>; positionals: string[] };
    if (!target || extra.length) return undefined;
    if (o["date-order"] && !["mdy", "dmy"].includes(o["date-order"])) throw new Error("--date-order 只能是 mdy 或 dmy");
    const shiftHours = o["shift-hours"] === undefined ? undefined : Number(o["shift-hours"]);
    if (Number.isNaN(shiftHours)) throw new Error("--shift-hours 要是數字"); // JSON 沒有 NaN，送過去會變成沒給
    const people = o.person && Object.fromEntries(o.person.map((p: string, i: number) => {
      const at = p.lastIndexOf("="); // 名字裡可能有等號，mid 不會有
      if (at < 1) throw new Error(`第 ${i + 1} 個 --person 要寫成 名字=mid`);
      return [p.slice(0, at), p.slice(at + 1)];
    }));
    const shared = { chat: o.chat, separate: o.separate, me: o.me, people };
    return cmd === "import-edit" ? { cmd: "importEdit", import: target, ...shared, preview: !o.yes } : {
      cmd: o.yes ? "importRun" : "importPreview", path: absolute(expandHome(target)), ...shared, names: o.name,
      dateOrder: o["date-order"], shiftHours, again: o.again,
    };
  } catch (err) {
    console.error((err as Error).message);
  }
}

const req = (cmd === "broadcast" || onArchive || onExport || readonlyBlocked ? undefined : (() => {
  switch (cmd) {
    case "import":
    case "import-edit":
      return importReq();
    case "imports":
      return { cmd };
    case "import-remove":
      return args[0] && { cmd: "importRemove", import: args[0] };
    case "import-restore":
      return args[0] && { cmd: "importRestore", import: args[0] };
    case "import-delete":
      return args[0] && { cmd: "importDelete", import: args[0] };
    case "importedchats":
      return { cmd: "importedChats" };
    case "chats":
      return { cmd: "chats", limit: args[0] ? Number(args[0]) : undefined, query: args[1] };
    case "read":
      return {
        cmd: "history",
        chat: args[0],
        count: args[1] ? Number(args[1]) : undefined,
        markRead: flags.has("--read"),
      };
    case "download":
      return { cmd: "download", messageId: args[0], preview: !flags.has("--full") };
    case "send":
      return { cmd: "send", chat: args[0], text: args.slice(1).join(" ") };
    case "sendfile":
      return { cmd: "sendFile", chat: args[0], path: args[1] };
    case "login":
      return { cmd: "login" };
    case "squares":
      return { cmd: "squares" };
    case "squarechats":
      return { cmd: "squareChats" };
    case "squareread":
      return { cmd: "squareRead", chat: args[0], count: args[1] ? Number(args[1]) : undefined, before: args[2] };
    case "sread":
      return { cmd: "squareHistory", chat: args[0], count: args[1] ? Number(args[1]) : undefined };
    case "state":
      return { cmd: "state" };
    case "settings":
      return { cmd: "settings" };
    case "set-notify-with-sub":
      // 參數是 notificationDisabledWithSub 的值：false＝enil 在線時手機照樣通知。
      if (args[0] !== "true" && args[0] !== "false") return undefined;
      return { cmd: "setNotifyWithSub", value: args[0] === "true" };
    default:
      return undefined;
  }
})());

if (!req && cmd !== "broadcast" && !onArchive && !onExport && !readonlyBlocked) {
  console.error(USAGE);
  process.exitCode = 2;
}

// 用 exitCode 而不是 process.exit()：stdout 導到管線時是非同步寫入，
// 立刻 exit 會把還沒排出去的內容截掉 —— 大量輸出時會吐出「看起來合法但少一截」的 JSON。
if (req) {
  try {
    const res = await ask(req);
    console.log(JSON.stringify(res.ok ? res.data : res, null, 2));
    process.exitCode = res.ok ? 0 : 1;
    warnMissing(res.missingImports);
    const { cmd, preview } = req as { cmd: string; preview?: boolean };
    if (res.ok && (cmd === "importPreview" || (cmd === "importEdit" && preview))) {
      console.error("\n沒有 --yes，什麼都還沒改。確認上面的內容無誤再加 --yes。");
      process.exitCode = 2;
    }
  } catch (err) {
    console.log(JSON.stringify({ ok: false, error: (err as Error).message }));
    process.exitCode = 1;
  }
}
