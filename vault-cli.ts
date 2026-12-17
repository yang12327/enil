// 加密鑰匙的指令。
//
//   npx tsx vault-cli.ts export-key <檔案>                  用自訂密碼匯出金鑰備份檔
//   npx tsx vault-cli.ts import-key <檔案> [--store 來源]   換電腦或鑰匙不見時，從備份檔救回
//   npx tsx vault-cli.ts unlock [--no-remember]             用開機密碼保管時，輸入密碼讓 daemon 解鎖
//
// 密碼只在終端機輸入，不顯示。不收指令參數、環境變數或管線：那些會留在歷史紀錄或程序清單。
// 成功 exit 0，失敗 exit 1，用法不對 exit 2。
import { existsSync, rmSync } from "node:fs";
import { connect, createServer } from "node:net";
import { parseArgs } from "node:util";
import { checkMatches, checkTarget, exportKey, importKey, importNotice, openBackup, readBackup } from "./vault-backup.js";
import { checkPassphrase, suggestPassphrase } from "./vault-format.js";
import { daemonAlive, expandHome, IS_WINDOWS, SOCK, sockPaths, STATE_DIR } from "./paths.js";
import { ask, CANCELLED } from "./prompt.js";
import { loadKey, probeHost, readVault, recommend, storeFrom, type StoreName } from "./vault-store.js";

const USAGE = "用法：\n  export-key <檔案.enilkey>\n  import-key <檔案.enilkey> [--store keyring|systemd|passphrase]\n  unlock [--no-remember]";

/**
 * 訂一組新密碼：輸入兩次，或直接按 Enter 產生一組。不合格就說明原因，重新問。
 * 輸出被導到檔案或別的程式時不產生：產生的密碼要印出來，會跟著寫進去。
 */
async function askNew(what: string): Promise<string> {
  console.log(`${what}：至少 12 個字，可以用中文。忘記就救不回來，請存進密碼管理員。`);
  const canShow = process.stdout.isTTY;
  for (;;) {
    let passphrase = await ask(canShow ? "新密碼（直接按 Enter 幫你產生一組）：" : "新密碼：", true);
    if (!passphrase && canShow) {
      const answer = await ask("產生的密碼會顯示在畫面上，捲回去也看得到。要產生嗎？(y/N) ");
      if (answer.trim().toLowerCase() !== "y") continue;
      passphrase = suggestPassphrase();
      console.log(`幫你產生的密碼：${passphrase}`);
    }
    try {
      checkPassphrase(passphrase);
      checkPassphrase(passphrase, await ask("再輸入一次：", true));
      return passphrase;
    } catch (err) {
      if ((err as Error).message === CANCELLED) throw err;
      console.log((err as Error).message);
    }
  }
}

/** 占住 daemon 的 socket 再做事：這段期間 daemon 啟動會看到「已經有一個在跑」而停下。 */
async function withoutDaemon(run: () => Promise<void>): Promise<void> {
  if (await daemonAlive()) throw new Error("daemon 還在跑，請先停掉再執行");
  const sock = sockPaths(STATE_DIR).at(-1)!;
  if (!IS_WINDOWS) rmSync(sock, { force: true }); // 沒人在聽，是上次留下的
  const server = createServer((c) => c.destroy());
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(sock, resolve));
  try { await run(); } finally { server.close(); }
}

/** 匯入只能放進自己寫得進去的來源。 */
function writable(flag?: string): Exclude<StoreName, "file"> | undefined {
  const store = storeFrom(flag, true);
  if (store === "file") throw new Error("鑰匙檔是由外面交進來的，import-key 不能寫，請選別的來源");
  return store;
}

async function runExport(file: string) {
  const cfg = readVault();
  if (!cfg) throw new Error("這台還沒有開啟加密，沒有鑰匙可以備份");
  checkTarget(file);
  if (existsSync(file)) throw new Error(`已經有這個檔案，不覆蓋：${file}`);
  const passphrase = cfg.store === "passphrase" ? await ask("開機密碼：", true) : undefined;
  const key = await loadKey(cfg, { passphrase });
  await exportKey(file, await askNew("備份檔的密碼"), cfg, key);
  console.log(`已匯出並確認打得開：${file}\n檔案和密碼請分開放，也不要只放在這台電腦。`);
}

async function runImport(file: string, flag?: string) {
  let store = writable(flag);
  const backup = readBackup(file);
  const key = await openBackup(backup, await ask("備份檔的密碼：", true));
  const old = readVault();
  const opened = checkMatches(key, old);
  console.log(opened ? `鑰匙對得上，抽查解開 ${opened} 筆。` : "鑰匙編號對得上，這台還沒有加密過的資料。");
  const notice = await importNotice(old);
  if (notice) {
    console.log(notice);
    await ask("按 Enter 繼續，Ctrl-C 取消：");
  }
  if (!store) {
    const advice = recommend(probeHost());
    console.log(advice.text);
    store = writable((await ask("鑰匙要放哪裡（keyring、systemd、passphrase）：")).trim())!;
  }
  const passphrase = store === "passphrase" ? await askNew("開機密碼") : undefined;
  await importKey(backup, key, store, { passphrase });
  console.log(`已匯入，鑰匙放在 ${store}。`);
}

/** 密碼經本機 socket 交給 daemon。留在記憶體的檔案只在 Linux 有，daemon 回報實際有沒有留。 */
async function runUnlock(remember: boolean) {
  if (readVault()?.store !== "passphrase") throw new Error("這台不是用開機密碼保管鑰匙，不用解鎖");
  if (!await daemonAlive()) throw new Error("daemon 沒在跑，請先啟動再解鎖");
  const passphrase = await ask("開機密碼：", true);
  const res = await new Promise<any>((resolve, reject) => {
    let buf = "";
    const sock = connect(SOCK, () => sock.write(JSON.stringify({ cmd: "unlock", passphrase, remember }) + "\n"));
    sock.setEncoding("utf8").on("data", (s) => { buf += s; }).on("error", reject);
    sock.on("data", () => { if (buf.includes("\n")) { sock.destroy(); resolve(JSON.parse(buf)); } });
    sock.on("close", () => reject(new Error("跟 daemon 的連線斷了，不知道有沒有解鎖")));
  });
  if (!res.ok) throw new Error(res.error);
  console.log(res.data.remembered ? "已解鎖。daemon 重開不用再輸入，重開機後要再輸入一次。" : "已解鎖。daemon 每次重開都要再輸入一次。");
}

try {
  const { values, positionals: [cmd, file, ...extra] } = parseArgs({ allowPositionals: true, options: { store: { type: "string" }, "no-remember": { type: "boolean" } } });
  const { store, "no-remember": noRemember } = values;
  const valid = cmd === "unlock" ? !file && !store
    : file && !extra.length && !noRemember && (cmd === "import-key" || (cmd === "export-key" && store === undefined));
  if (!valid) {
    console.error(USAGE);
    process.exitCode = 2;
  } else if (!process.stdin.isTTY) {
    throw new Error("要在終端機執行，密碼不能用管線送進來");
  } else if (cmd === "unlock") {
    await runUnlock(!noRemember);
  } else if (!(await import("node:module")).isBuiltin?.("node:sqlite")) {
    throw new Error("這個指令要 Node 22.13 以上"); // 上鎖才用得到，先擋下，不要等輸入完密碼才說
  } else if (cmd === "export-key") {
    await runExport(expandHome(file!));
  } else {
    await withoutDaemon(() => runImport(expandHome(file!), store));
  }
} catch (err) {
  console.error((err as Error).message);
  process.exitCode = 1;
}
