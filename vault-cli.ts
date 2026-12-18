// 加密鑰匙的指令。
//
//   npx tsx vault-cli.ts status                             有沒有開、鑰匙在哪、還剩多少明文
//   npx tsx vault-cli.ts enable [--store 來源]              開啟加密，轉換既有的檔案
//   npx tsx vault-cli.ts disable                            解回明文，鑰匙留著
//   npx tsx vault-cli.ts clean                              刪掉開啟前留下的明文備份
//   npx tsx vault-cli.ts export-key <檔案>                  用自訂密碼匯出金鑰備份檔
//   npx tsx vault-cli.ts import-key <檔案> [--store 來源]   換電腦或鑰匙不見時，從備份檔救回
//   npx tsx vault-cli.ts unlock [--no-remember]             用開機密碼保管時，輸入密碼讓 daemon 解鎖
//   npx tsx vault-cli.ts lock                               清掉 daemon 手上的鑰匙，之後要再 unlock
//   npx tsx vault-cli.ts move --store 來源                  換保管方式，存檔不重寫
//   npx tsx vault-cli.ts rotate                             換一把新鑰匙，所有加密過的檔案重寫
//   npx tsx vault-cli.ts reset                              鑰匙找不回來時：舊檔改名保留，之後用 enable 重新開始
//
// 密碼只在終端機輸入，不顯示。不收指令參數、環境變數或管線：那些會留在歷史紀錄或程序清單。
// 成功 exit 0，失敗 exit 1，用法不對 exit 2。
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { connect, createServer } from "node:net";
import { basename, resolve as fullPath } from "node:path";
import { parseArgs } from "node:util";
import { anySealed, backupState, scanSealed, checkMatches, checkTarget, exportKey, importKey, importNotice, openBackup, readBackup } from "./vault-backup.js";
import { checkPassphrase, suggestPassphrase } from "./vault-format.js";
import { ARCHIVE_FILE, daemonAlive, expandHome, listenAlone, SOCK, sockPaths, STATE_DIR } from "./paths.js";
import { ask, CANCELLED } from "./prompt.js";
import { lockVault, openVault } from "./vault.js";
import { beginRotate, countRows, createVault, dropPending, dropPlain, finishRotate, leftovers, lockedFiles, moveKey, NOT_WIPED, plainBackups, resetBlocked, resetPending, resetPlan, resetVault, type ResetPlan, rotateFiles, turnOff, turnOn, type Converted } from "./vault-migrate.js";
import { plainState } from "./state-file.js";
import { userInfo } from "node:os";
import { loadKey, probeHost, readVault, recommend, storeFrom, whyNoKey, type HostFacts, type StoreName, type VaultConfig } from "./vault-store.js";

const USAGE = "用法：\n  status\n  enable [--store keyring|systemd|passphrase|file] [--accept-same-disk]\n  disable\n  clean\n  export-key <檔案.enilkey>\n  import-key <檔案.enilkey> [--store keyring|systemd|passphrase]\n  unlock [--no-remember]\n  lock\n  move --store keyring|systemd|passphrase\n  rotate\n  reset";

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
  const server = createServer((c) => c.destroy());
  try {
    await listenAlone(server, sockPaths(STATE_DIR).at(-1)!);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err;
    throw new Error("daemon 還在跑（或另一個視窗正在執行加密的指令），請先停掉再執行");
  }
  try { await run(); } finally { server.close(); }
}

/** 匯入只能放進自己寫得進去的來源。 */
function writable(flag?: string): Exclude<StoreName, "file"> | undefined {
  const store = storeFrom(flag, true);
  if (store === "file") throw new Error("鑰匙檔是由外面交進來的，import-key 不能寫，請選別的來源");
  if (store === "systemd") systemdOrSay();
  return store;
}

/** 用開機密碼保管的才要問。 */
const askBoot = async (cfg: VaultConfig) => cfg.store === "passphrase" ? await ask("開機密碼：", true) : undefined;

/** boot：已經知道的開機密碼，不用再問一次。local：在 enable 裡面，占著 socket 的是自己，不能去問 daemon。 */
async function runExport(file: string, boot?: string, local = false) {
  const cfg = readVault();
  if (!cfg) throw new Error("這台還沒有開啟加密，沒有鑰匙可以備份");
  checkTarget(file);
  if (existsSync(file)) throw new Error(`已經有這個檔案，不覆蓋：${file}`);
  // daemon 開著就由它做：有些保管方式只有它拿得到鑰匙
  if (!local && cfg.on && await daemonAlive()) {
    await request({ cmd: "export-key", path: fullPath(file), passphrase: await askNew("備份檔的密碼") });
  } else {
    const key = await loadKey(cfg, { passphrase: boot ?? await askBoot(cfg) });
    await exportKey(file, await askNew("備份檔的密碼"), cfg, key);
  }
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
    store = writable((await ask(`鑰匙要放哪裡（${choices(process.platform).filter((s) => s !== "file").join("、")}）：`)).trim())!;
  }
  const passphrase = store === "passphrase" ? await askNew("開機密碼") : undefined;
  await importKey(backup, key, store, { passphrase });
  console.log(`已匯入，鑰匙放在 ${store}。`);
}

/** 經本機 socket 請 daemon 做一件事。 */
async function request(req: object): Promise<any> {
  const res = await new Promise<any>((resolve, reject) => {
    let buf = "";
    const sock = connect(SOCK, () => sock.write(JSON.stringify(req) + "\n"));
    sock.setEncoding("utf8").on("error", reject).on("data", (s) => {
      buf += s;
      if (buf.includes("\n")) { sock.destroy(); resolve(JSON.parse(buf)); }
    });
    sock.on("close", () => reject(new Error("跟 daemon 的連線斷了，不知道有沒有做完")));
  });
  if (!res.ok) throw new Error(res.error);
  return res.data;
}

/** 密碼經本機 socket 交給 daemon。留在記憶體的檔案只在 Linux 有，daemon 回報實際有沒有留。 */
async function runUnlock(remember: boolean) {
  if (readVault()?.store !== "passphrase") throw new Error("這台不是用開機密碼保管鑰匙，不用解鎖");
  if (!await daemonAlive()) throw new Error("daemon 沒在跑，請先啟動再解鎖");
  const { remembered } = await request({ cmd: "unlock", passphrase: await ask("開機密碼：", true), remember });
  console.log(remembered ? "已解鎖。daemon 重開不用再輸入，重開機後要再輸入一次。" : "已解鎖。daemon 每次重開都要再輸入一次。");
}

/** 清掉 daemon 手上的鑰匙。daemon 沒開就清掉留在記憶體檔案的那份。 */
async function runLock() {
  const cfg = readVault();
  if (cfg?.store !== "passphrase") throw new Error("這台不是用開機密碼保管鑰匙，daemon 會自己再拿回來，lock 沒有用");
  if (await daemonAlive()) {
    await request({ cmd: "lock" });
    console.log("已鎖上，daemon 已經結束：收訊息、提醒都停了。\n由 systemd 這類服務管理員啟動的會自己重新啟動，停在等待解鎖，要用時執行 unlock；\n" +
      "直接執行的（例如 Windows）要自己再啟動 daemon，再執行 unlock。");
  } else {
    lockVault(cfg);
    console.log("已清掉留在記憶體的鑰匙。下次啟動 daemon 要執行 unlock。");
  }
}

/** 保管處裡沒刪成的舊鑰匙。 */
function droppedOrSay(errors: Converted[], done: string) {
  if (errors.length) throw new Error(`${done}，但保管處裡的舊鑰匙沒刪掉：${errors.map((e) => `${e.file}：${e.error}`).join("；")}。再執行一次同一個指令會再刪`);
}

/**
 * 一般使用者請 systemd 保管鑰匙，要 systemd 256 以上而且服務有開。不夠的話講清楚還能怎麼做，不改用別的、也不存明文。
 * 開機後 systemd 還沒準備好的情況不在這裡：daemon 拿不到會一直重試。
 */
function systemdOrSay(f: HostFacts = probeHost(), firstEnable = false): void {
  if (f.platform !== "linux") throw new Error("systemd 只有 Linux 有，請選別的保管方式。沒有更動任何檔案");
  if ((f.systemd ?? 0) >= 256 && f.userCreds) return;
  if (f.systemd !== undefined && f.systemd >= 256) {
    throw new Error(`systemd ${f.systemd} 夠新，但它的加解密服務沒有開（找不到 /run/systemd/io.systemd.Credentials），鑰匙不能放在 systemd。沒有更動任何檔案。\n` +
      "可以請管理員啟用 systemd-creds.socket 後再試一次，或改用 --store passphrase，每次開機由人輸入密碼。");
  }
  const why = f.systemd === undefined ? "這台沒有 systemd" : `這台的 systemd 是 ${f.systemd}，一般使用者要 256 以上才能請它保管鑰匙`;
  // 六步教學只給第一次 enable；import-key、move 換不成系統服務（它要從 enable 開始），只提示可用的
  if (systemServiceRange(f) && !firstEnable) throw new Error(`${why}，鑰匙不能放在 systemd。沒有更動任何檔案。\n這裡可以改用 --store passphrase，每次開機由人輸入密碼。`);
  throw new Error(`${why}，鑰匙不能放在 systemd。沒有更動任何檔案。\n${recommend(f).text}${systemServiceRange(f) ? "\n\n" + systemServiceSteps() : ""}`);
}

/** systemd 250～255：一般使用者不能請它保管，但系統服務可以在啟動時交鑰匙檔進來。 */
const systemServiceRange = (f: HostFacts) => f.platform === "linux" && f.systemd !== undefined && f.systemd >= 250 && f.systemd < 256;

/** 教學裡的暫存鑰匙檔。只有鑰匙來源就是它時，才叫人交付後刪掉。 */
const TUTORIAL_KEY = "/dev/shm/enil-key";

/**
 * 改用系統服務要做的事，依序印給人看。要 sudo 的由人自己執行，enil 不提權。
 * from：已經做完前幾步時從第幾步開始印（enable 成功後從加密交付開始）。
 * key：實際的鑰匙檔。不是教學暫存檔時用它交付，不叫人刪（那是使用者自己的檔）。
 */
/** 變成 shell 的一個參數：整個用單引號包起來，裡面的單引號寫成 '\''。 */
const shellArg = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

function systemServiceSteps(from = 1, key = TUTORIAL_KEY): string {
  const repo = import.meta.dirname, user = userInfo().username;
  const tutorial = key === TUTORIAL_KEY;
  const encrypt = `sudo mkdir -p -m 700 /etc/credstore.encrypted && sudo systemd-creds encrypt --name=enil-key ${tutorial ? key : shellArg(key)} /etc/credstore.encrypted/enil-key`;
  const steps = [
    ["準備鑰匙（放在關機就消失的地方；已經有這個檔會失敗，可能是上次還沒交付，先確認做到第幾步，不要刪掉重來）", `(set -o noclobber; umask 077; head -c 32 /dev/urandom | base64 > ${TUTORIAL_KEY})`],
    ["開啟加密（先停掉 daemon）", `ENIL_KEY_FILE=${TUTORIAL_KEY} npx tsx vault-cli.ts enable --store file`],
    tutorial ? ["加密交給 systemd，再刪掉明文的鑰匙", `${encrypt} && rm ${TUTORIAL_KEY}`] : [`用你的鑰匙檔 ${key} 交給 systemd（檔案留給你自己處理，enil 不會叫你刪）`, encrypt],
    ["停掉原本的 user service", "systemctl --user disable --now enil"],
    ["安裝系統服務", `sed -e "s|@REPO@|${repo}|g" -e "s|@USER@|${user}|g" ${repo}/enil-system.service | sudo tee /etc/systemd/system/enil.service`],
    ["啟用", "sudo systemctl daemon-reload && sudo systemctl enable --now enil"],
  ];
  return `改用系統服務（enil-system.service）由 systemd 在開機時交鑰匙，要用 sudo 的指令請自己依序執行：\n` +
    steps.slice(from - 1).map(([what, cmd], i) => `  ${i + from}. ${what}：\n     ${cmd}`).join("\n");
}

/** 互動選單列這個平台能用的保管方式。明確用 --store 指定的照舊檢查、報錯。 */
const choices = (platform: string): StoreName[] =>
  platform === "win32" ? ["keyring", "passphrase"] : platform === "darwin" ? ["keyring", "file", "passphrase"] : ["keyring", "systemd", "file", "passphrase"];

async function runMove(flag: string) {
  const cfg = readVault();
  if (!cfg) throw new Error("這台還沒有開啟加密，沒有鑰匙可以搬");
  const to = storeFrom(flag, false)!;
  if (to === "systemd") systemdOrSay();
  if (to === "file") throw new Error(`鑰匙檔是由外面交進來的，enil 不能寫，請選 ${choices(process.platform).filter((s) => s !== "file").join("、")}`);
  if (cfg.store === to) {
    if (!cfg.drop?.length) return void console.log(`鑰匙已經放在 ${to}。`);
    droppedOrSay(await dropPending(), "這次只清理上次留下的舊鑰匙");
    return void console.log("這次只清理：上次留下的舊鑰匙已經刪掉，鑰匙還是放在 " + to + "。");
  }
  console.log(`同一把鑰匙改放到 ${to}，存檔不重寫。新的存好、讀回來對得上才換，換好才刪舊的。\n之後：${WEAKNESS[to]()}。`);
  if ((await ask("輸入 move 繼續，其他的會取消：")).trim().toLowerCase() !== "move") throw new Error("已取消，沒有更動任何檔案");
  const passphrase = await askBoot(cfg);
  await moveKey(to, { passphrase, newPassphrase: to === "passphrase" ? await askNew("新的開機密碼") : undefined });
  droppedOrSay(await dropPending(), `鑰匙已經改放在 ${to}`);
  console.log(`鑰匙已經改放在 ${to}。${cfg.store === "file" ? "原本的鑰匙檔是外面交進來的，enil 沒有動它，要不要留請自己決定；ENIL_KEY_FILE 之後可以拿掉。" : "原本那份也刪了。"}金鑰備份不用重新匯出。`);
  if (to === "passphrase") console.log("啟動 daemon 之後要執行 unlock 輸入密碼，它才會登入。重開機後也要。");
}

async function runRotate() {
  const cfg = readVault();
  if (!cfg) throw new Error("這台還沒有開啟加密，沒有鑰匙可以換");
  if (!cfg.old && cfg.drop?.some((d) => d.from === "rotate")) { // 上次換好了，只是舊的沒刪成：再跑一次不是再換一把
    droppedOrSay(await dropPending(), "這次只清理上次換鑰匙留下的舊鑰匙，沒有換新的");
    return void console.log("這次只清理：上次換鑰匙留下的舊鑰匙已經刪掉，沒有換新的。要再換一把，請再執行一次 rotate。");
  }
  if (cfg.old) console.log("接著做上次沒做完的換鑰匙。");
  else {
    console.log("會換一把新的鑰匙，所有加密過的檔案（含匯入、撤回的批次與提醒）都重寫一次。\n" +
      "換好之後，舊的金鑰備份只打得開換之前留下的檔案副本，所以最後會請你重新匯出備份，匯出了才刪舊鑰匙。\n" +
      "如果是懷疑備份外洩才換：換鑰匙只保護之後的檔案，別人已經拿走的舊副本救不回來。");
    if ((await ask("輸入 rotate 繼續，其他的會取消：")).trim().toLowerCase() !== "rotate") throw new Error("已取消，沒有更動任何檔案");
  }
  const boot = await askBoot(cfg);
  await beginRotate(boot);
  const results = await rotateFiles(boot);
  report(results, "換成新鑰匙");
  if (results.some((r) => r.error)) throw new Error("有檔案還沒換完，兩把鑰匙都留著。排除上面的原因後再執行一次 rotate");
  if (backupState(readVault()!) !== "ok") {
    console.log("資料都換成新鑰匙了。舊的金鑰備份打不開它們，刪掉舊鑰匙之前請匯出新的備份。");
    await offerBackup(boot);
    if (backupState(readVault()!) !== "ok") throw new Error("還沒匯出新的備份，舊鑰匙先留著（status 會提醒）。匯出之後再執行一次 rotate，才會刪掉舊鑰匙");
  }
  droppedOrSay(await finishRotate(), "資料都換成新鑰匙了，設定裡也拿掉了舊鑰匙");
  console.log("換好了，舊鑰匙已經刪掉。舊的金鑰備份打得開換之前留下的檔案副本，打不開現在的資料；要不要刪由你決定。");
}

async function runReset() {
  const pending = resetPending();
  const resume = pending && "plan" in pending ? pending.plan : undefined;
  if (resume) console.log("上次確認過的 reset 沒做完，接著把那幾個檔改名：");
  else if (pending && "stale" in pending) console.log(`${pending.stale}，不能直接接著做，要重新確認一次。`);
  const plan = resume ?? await confirmReset();
  for (const f of resetVault(plan, !resume)) console.log(`  已改名：${f}`);
  console.log(AFTER_RESET);
}

/** 第一次（或進度對不上時）：查准不准、列出清單、要人輸入 reset。 */
async function confirmReset(): Promise<ResetPlan> {
  let cfg = readVault();
  // 開機密碼保管的要問：沒輸入不能當成遺失。忘了就直接按 Enter
  const typed = cfg?.store === "passphrase" ? await ask("開機密碼（真的忘了就直接按 Enter）：", true) : "";
  const blocked = await resetBlocked(typed || undefined);
  if (blocked) throw new Error(`${blocked}。沒有更動任何檔案`);
  cfg = readVault();
  const files = lockedFiles();
  console.log("鑰匙找不回來時才用 reset。有金鑰備份檔和密碼的話，請改用 import-key，全部都救得回來。" +
    (cfg?.backup ? `\n你在 ${new Date(cfg.backup.at).toLocaleDateString()} 匯出過金鑰備份，先找找看。` : "") +
    `\n以下的檔案會改名保留（加上 .locked-日期），不會刪：\n${files.join("\n")}\n` +
    "LINE 的登入憑證也在裡面，之後要重新掃 QR。日後找到這把鑰匙的金鑰備份和密碼，加密過的部分仍可解開；明文的部分原樣在改名的檔案裡。");
  const plan = resetPlan(files);
  if ((await ask("確定鑰匙找不回來，輸入 reset 繼續，其他的會取消：")).trim().toLowerCase() !== "reset") throw new Error("已取消，沒有更動任何檔案");
  return plan;
}

const AFTER_RESET = "要用新鑰匙重新開始，請先執行 enable，做完再啟動 daemon 掃 QR。在那之前不要啟動 daemon：它會用明文從頭開始寫。\n" +
    "日後要解開改名的檔：把它們改回原名放進另一個資料夾，用 ENIL_STATE_DIR 指到那裡，再用金鑰備份執行 import-key。";

// ------------------------------------------------------------------ 開、關、查、清

/** 各種保管方式擋不住什麼。只說「已加密」會讓人以為什麼都擋得住。 */
const WEAKNESS: Record<StoreName, () => string> = {
  keyring: () => "系統保管處。硬碟或資料夾被拿走時擋得住，前提是電腦的登入密碼夠強",
  systemd: () => probeHost().tpm ? "systemd，有 TPM。硬碟被拿走時擋得住，整台被搬走時擋不住" : "systemd，沒有 TPM。資料夾被複製走時擋得住，硬碟被拿走時擋不住",
  file: () => readVault()?.acceptSameDisk ? "外面給的鑰匙檔，你同意過它可能跟資料在同一顆硬碟。硬碟被拿走時擋不住" : "外面給的鑰匙檔（ENIL_KEY_FILE）。擋不擋得住，看那個檔放在哪裡",
  passphrase: () => "開機密碼，每次開機由人輸入。整台被搬走時也擋得住，前提是密碼夠強",
};

async function runStatus() {
  const cfg = readVault();
  const rows = countRows();
  console.log(cfg?.on ? "加密：開著" : cfg ? "加密：關著，鑰匙還留著"
    : anySealed(scanSealed()) ? "加密：沒有 vault.json，但這裡有加密過的資料。有金鑰備份的話用 import-key 救回"
    : "加密：沒有開。訊息和登入憑證都是明文");
  if (cfg) {
    console.log(`鑰匙：${WEAKNESS[cfg.store]()}。\n      用同一個帳號執行的程式都擋不住。`);
    const alive = cfg.on && await daemonAlive();
    const why = alive ? ((await request({ cmd: "state" })).vault ?? { error: "daemon 是舊版，請重新啟動它" }).error : (await whyNoKey(cfg))?.message;
    console.log(`鑰匙現在拿得到嗎：${!why ? "可以" : !alive && cfg.store === "passphrase" ? "要由人輸入開機密碼" : `不行，${why}`}`);
    if (cfg.old) console.log("換鑰匙（rotate）還沒做完，再執行一次 rotate 會接著做完");
    if (cfg.drop?.length) console.log(`保管處裡還有 ${cfg.drop.length} 把舊鑰匙沒刪掉，再執行一次 rotate 或 move 會再刪`);
    console.log("金鑰備份：" + { none: "還沒有備份。這台壞了就讀不回來，請執行 export-key", outdated: "過期了，備份的是以前的鑰匙，請重新執行 export-key", ok: `有，${new Date(cfg.backup?.at ?? 0).toLocaleDateString()} 匯出` }[backupState(cfg)]);
  }
  for (const { file, plain, sealed, error } of rows) {
    console.log(`${basename(file)}：${error ? `讀不了（${error}）` : `明文 ${plain} 筆，加密 ${sealed} 筆`}`);
  }
  if (cfg?.on && rows.some((r) => r.plain)) console.log("還有明文。重新啟動 daemon 會再轉一次；寫到一半斷掉的行看不懂，會原樣留著。");
  for (const f of plainBackups()) console.log(`開啟加密前的明文存檔還在：${f}（可以用 clean 刪掉）`);
  for (const f of leftovers()) console.log(`上次中斷留下的暫存檔，可能是明文：${f}（再執行一次 enable 或重新啟動 daemon 會刪掉）`);
  if (cfg?.on && plainState()) console.log("state.json 還是開啟前的明文（有聊天室名稱與預覽）。再執行一次 enable 或重新啟動 daemon 會換掉");
}

/** 加密後要改用法的工具。偵測不到別台電腦上的，所以一律列出。 */
const AFFECTED = `開啟之後，直接讀檔案的工具會讀不到內容，要先改好：
- enil 的 TUI：要先更新到這一版。舊版搜尋會顯示找不到。${process.platform === "win32" ? "連進來時的提醒只寫在 daemon 的 log。" : ""}
- 用 jq 讀 archive.jsonl 的指令或程式：改成 npx tsx cli.ts archive | jq …，條件不用改。
- 用 tail -f 追 archive.jsonl 的：改成 npx tsx cli.ts archive --follow。
- cc-mods-enil 的訊息搜尋：更新前會找不到，裝在別台電腦也一樣。
${process.platform === "linux" ? "- 讀 state.json 的（例如 omarchy 外掛）：有記憶體資料夾（/run/user/…）就不用改，但 swap 沒加密的話內容可能被寫到硬碟；沒有的話只剩未讀數和登入狀態，要改用 npx tsx cli.ts state。"
    : "- 讀 state.json 的：只剩未讀數和登入狀態，名稱與內容改用 npx tsx cli.ts state。"}
- 舊版的 enil：讀不了加密過的資料。要換回去，先執行 disable。`;

/** 現在正開著存檔的程式（只有 Linux 查得到，而且只看得到自己的）。 */
function readers(): string[] {
  if (process.platform !== "linux" || !existsSync(ARCHIVE_FILE)) return [];
  const file = realpathSync(ARCHIVE_FILE);
  return readdirSync("/proc").filter((pid) => /^\d+$/.test(pid)).flatMap((pid) => {
    try {
      const open = readdirSync(`/proc/${pid}/fd`).some((fd) => { try { return readlinkSync(`/proc/${pid}/fd/${fd}`) === file; } catch { return false; } });
      return open ? [`${readFileSync(`/proc/${pid}/comm`, "utf8").trim()}（${pid}）`] : [];
    } catch {
      return []; // 別人的程式，或剛好結束了
    }
  });
}

/** 印出每個檔的結果。有沒轉成的就丟錯。 */
function report(results: Converted[], did: string) {
  for (const { file, changed, kept, error } of results) {
    if (error) console.log(`  ${basename(file)}：${error}，原檔沒有動`);
    else if (changed || kept) console.log(`  ${basename(file)}：${did} ${changed} 筆${kept ? `，${kept} 筆沒換、原樣留著` : ""}`);
  }
}

async function runEnable(flag?: string, acceptSameDisk = false) {
  const old = readVault();
  if (old && flag && storeFrom(flag, true) !== old.store) throw new Error(`這台已經有一把鑰匙，放在 ${old.store}。直接執行 enable 會沿用它`);
  if (old?.on && !countRows().some((r) => r.plain || r.error) && !leftovers().length && !plainState()) return void console.log("已經開著，資料檔都轉完了。刻意留著的明文備份請看 status。");
  let store = old?.store ?? storeFrom(flag, true);
  const host = probeHost();
  const advice = old ? undefined : recommend(host);
  // 鑰匙檔：指到不存在的路徑先報錯，不引導重建；系統服務那條沒有鑰匙檔就把整套步驟印出來
  const keyPath = process.env.ENIL_KEY_FILE ? fullPath(process.env.ENIL_KEY_FILE) : undefined;
  const fileNotReady = () => {
    if (old || store !== "file") return;
    if (keyPath && !existsSync(keyPath)) throw new Error(`ENIL_KEY_FILE 指到的檔不存在：${keyPath}。沒有更動任何檔案`);
    if (systemServiceRange(host) && !host.keyFile) throw new Error(`還沒有鑰匙檔，沒有更動任何檔案。\n${systemServiceSteps()}`);
  };
  if (store === "systemd") systemdOrSay(host, !old); // 已經有設定的只是補轉，不給第一次的教學
  fileNotReady();

  console.log(AFFECTED);
  const open = readers();
  if (open.length) console.log(`現在正開著 archive.jsonl 的程式：${open.join("、")}`);
  if ((await ask("\n都處理好了就輸入 enable 繼續，其他的會取消：")).trim().toLowerCase() !== "enable") throw new Error("已取消，沒有更動任何檔案");

  if (advice && !store) {
    console.log(advice.text);
    store = storeFrom((await ask(`鑰匙要放哪裡（${choices(host.platform).join("、")}，直接按 Enter 用 ${advice.store}）：`)).trim() || advice.store, true)!;
    if (store === "systemd") systemdOrSay(host, true);
    fileNotReady();
  }
  let passphrase: string | undefined;
  if (old) {
    passphrase = await askBoot(old);
    await loadKey(old, { passphrase });
  } else {
    if (store === "passphrase") passphrase = await askNew("開機密碼");
    await createVault(store!, { passphrase, acceptSameDisk }).catch((err: Error) => {
      throw /同一顆硬碟/.test(err.message) ? new Error(`${err.message}\n可以接受的話，加上 --store file --accept-same-disk 再執行一次`) : err;
    });
  }
  if (backupState(readVault()!) !== "ok") await offerBackup(passphrase);

  console.log("開始轉換既有的檔案……");
  const results = await turnOn(passphrase);
  report(results, "加密了");
  console.log(`加密已經開啟。鑰匙：${WEAKNESS[store!]()}。`);
  if (store === "passphrase") console.log("啟動 daemon 之後要執行 unlock 輸入密碼，它才會登入。重開機後也要。");
  // 已經是系統服務交進來的（沒有 ENIL_KEY_FILE）就不用再教
  if (store === "file") console.log(systemServiceRange(host) && !old && keyPath ? systemServiceSteps(3, keyPath) : "執行 daemon 的環境也要有同一個 ENIL_KEY_FILE，不然它拿不到鑰匙。");
  const left = plainBackups();
  if (left.length) console.log(`轉換前的明文存檔先留著：${left.join("、")}\n重開機後確認存檔都解得開，就會自動刪掉。想提早刪可以用 clean。`);
  console.log(NOT_WIPED);
  if (results.some((r) => r.error)) throw new Error("有檔案還是明文。排除原因後重新啟動 daemon，或再執行一次 enable，會接著轉完");
}

/** 開啟之前請人備份鑰匙。可以略過，但要明白說出來。 */
async function offerBackup(boot?: string) {
  console.log("請把金鑰備份到一個檔案，最好放在別的裝置。沒有備份的話，這台壞了或重灌後，存檔就讀不回來。");
  for (;;) {
    const file = (await ask("備份檔要存在哪裡（例如 D:\\enil.enilkey；略過請輸入 skip）：")).trim();
    if (file.toLowerCase() === "skip") return void console.log("先不備份。之後可以用 export-key 匯出，status 會一直提醒。");
    if (!file) continue;
    try {
      return await runExport(expandHome(file), boot, true);
    } catch (err) {
      if ((err as Error).message === CANCELLED) throw err;
      console.log((err as Error).message);
    }
  }
}

async function runDisable() {
  const cfg = readVault();
  if (!cfg) return void console.log("這台沒有開過加密。");
  if ((await ask("訊息和登入憑證會變回明文。輸入 disable 繼續，其他的會取消：")).trim().toLowerCase() !== "disable") throw new Error("已取消，沒有更動任何檔案");
  const results = await turnOff(await askBoot(cfg));
  report(results, "解回");
  const errors = results.filter((r) => r.error);
  const rescue = "要救的話：先把移出來的內容放進另一個資料夾，用 ENIL_STATE_DIR 指到那裡，再用那把鑰匙的備份執行 import-key";
  if (errors.length && errors.every((r) => r.cleanup)) throw new Error(`加密已經關閉，舊版也讀得到，但清理沒完成：${errors.map((r) => basename(r.file)).join("、")}。可以自己刪掉，或再執行一次 disable`);
  if (errors.length && readVault()?.on === false) throw new Error(`設定已關閉，但以下資料還沒解回：${errors.map((r) => basename(r.file)).join("、")}（行號見上面），原檔都留著。\n` +
    `排除上面的原因後再執行一次 disable。解不開的可能是別把鑰匙加密的，或是寫到一半斷掉的。\n${rescue}`);
  const done = results.filter((r) => !r.error && r.changed).map((r) => basename(r.file));
  if (done.length && errors.length) throw new Error(`關閉沒做完，加密還開著。已解回：${done.join("、")}；沒完成：${errors.map((r) => basename(r.file)).join("、")}。\n` +
    "排除上面的原因（例如硬碟空間不夠、檔案被占用）後再執行一次 disable。不關了的話，重新啟動 daemon 會把已解回的再加密");
  if (errors.some((r) => r.undecryptable)) throw new Error("有內容解不開，所以加密還開著，什麼都沒有改。\n" +
    "解不開的可能是別把鑰匙加密的，或是寫到一半斷掉的。不要了的話，把那個檔（或那幾行）移到別的資料夾，再執行一次 disable。\n" +
    rescue);
  if (errors.length) throw new Error("有檔案沒解回來，所以加密還開著，什麼都沒有改。排除上面的原因後再執行一次 disable");
  console.log("加密已經關閉，舊版也讀得到。鑰匙還留著，之後再開會用同一把。");
}

async function runClean() {
  if (!plainBackups().length) return void console.log("沒有留下明文備份。");
  const cfg = readVault();
  const failed = await openVault({ passphrase: cfg?.on ? await askBoot(cfg) : undefined, remember: false });
  if (failed) throw failed;
  if ((await ask(`會刪掉：\n${plainBackups().join("\n")}\n裡面的訊息現在的存檔都有，才會刪。輸入 clean 繼續，其他的會取消：`)).trim().toLowerCase() !== "clean") throw new Error("已取消，沒有刪掉任何檔案");
  const { dropped, kept } = dropPlain();
  if (dropped.length) console.log(`已刪掉：${dropped.join("、")}\n${NOT_WIPED}`);
  if (kept.length) throw new Error(`裡面有現在的存檔沒有的內容，沒有刪，請自己看過：${kept.join("、")}`);
}

try {
  const { values, positionals: [cmd, file, ...extra] } = parseArgs({
    allowPositionals: true,
    options: { store: { type: "string" }, "no-remember": { type: "boolean" }, "accept-same-disk": { type: "boolean" } },
  });
  const { store } = values;
  /** 每個指令要不要給檔案、可以帶哪些選項。 */
  const commands: Record<string, { file?: true; options?: string[] }> = {
    status: {}, enable: { options: ["store", "accept-same-disk"] }, disable: {}, clean: {},
    "export-key": { file: true }, "import-key": { file: true, options: ["store"] }, unlock: { options: ["no-remember"] },
    lock: {}, move: { options: ["store"] }, rotate: {}, reset: {},
  };
  const known = Object.hasOwn(commands, cmd ?? "") ? commands[cmd] : undefined;
  const valid = known && Boolean(file) === Boolean(known.file) && !extra.length && Object.keys(values).every((o) => known.options?.includes(o))
    && (!values["accept-same-disk"] || store === "file") && (cmd !== "move" || store !== undefined);
  if (!valid) {
    console.error(USAGE);
    process.exitCode = 2;
  } else if (cmd === "status") {
    await runStatus();
  } else if (cmd === "lock") {
    await runLock();
  } else if (!process.stdin.isTTY) {
    throw new Error("要在終端機執行，密碼不能用管線送進來");
  } else if (cmd === "unlock") {
    await runUnlock(!values["no-remember"]);
  } else if (!(await import("node:module")).isBuiltin?.("node:sqlite")) {
    throw new Error("這個指令要 Node 22.13 以上"); // 上鎖才用得到，先擋下，不要等輸入完密碼才說
  } else if (cmd === "export-key") {
    await runExport(expandHome(file!));
  } else if (cmd === "import-key") {
    await withoutDaemon(() => runImport(expandHome(file!), store));
  } else if (cmd === "enable") {
    mkdirSync(STATE_DIR, { recursive: true }); // 全新安裝，daemon 還沒啟動過
    await withoutDaemon(() => runEnable(store, values["accept-same-disk"]));
  } else if (cmd === "move") {
    await withoutDaemon(() => runMove(store!));
  } else if (cmd === "rotate" || cmd === "reset") {
    await withoutDaemon(cmd === "rotate" ? runRotate : runReset);
  } else {
    await withoutDaemon(cmd === "disable" ? runDisable : runClean);
  }
} catch (err) {
  console.error((err as Error).message);
  process.exitCode = 1;
}
