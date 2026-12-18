// LINE daemon：唯一持有 LINE session 的 process。
// 跑：npx tsx daemon.ts   （或 systemd user unit，見 enil.service）
//
// 為什麼一定要 daemon（不是每個指令自己登入）：
//   1. refreshToken 是 rotate 的，兩個 process 同時登入會互相洗掉憑證，最後退回掃 QR。
//   2. 收訊息靠 listen() 常駐輪詢，一次性指令拿不到「剛剛進來的訊息」。
//
// 對外兩個介面：
//   - state.json  唯讀快照，給 omarchy bar widget 輪詢（含登入狀態與 QR 路徑）
//   - unix socket 一行一個 JSON 請求，回一行 JSON，給 CLI / MCP / agent
//
// socket 與 state 在「登入之前」就先建立：headless 跑的時候，QR 沒有終端機可印，
// 必須透過 state 交給 UI 顯示，否則第一次登入根本做不到。
import { createServer, type Socket } from "node:net";
import { createHash, timingSafeEqual } from "node:crypto";
import qrcode from "qrcode-terminal";
import { chmodSync, closeSync, existsSync, mkdirSync, readFileSync, openSync, readdirSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { type ChildProcess, execFile } from "node:child_process";
import { basename, join, sep } from "node:path";
import { callerOf, type Chat, type ChatEvent, Line, type Msg } from "./line.js";
import { NeedsQrLogin } from "./login.js";
import { Backlog, type Last, type Latest, type Missing, within } from "./catchup.js";
import { APNS_FILE, CATCHUP_FILE, expandHome, IS_WINDOWS, listenAlone, MEDIA_DIR, PUSH_DEVICES_FILE, REMOTE_TOKEN_FILE, sockPaths, STATE_DIR } from "./paths.js";
import { appendArchive, archiveLines, cleanBatches, readArchive, roomOf, unreadableLines } from "./archive.js";
import { historyPage } from "./import-merge.js";
import { uploadCancel, uploadChunk, uploadStart } from "./import-upload.js";
import { downloadCancel, downloadChunk, inTurn, offer, ticket } from "./export-download.js";
import { backupContent, deleteImport, editImport, exportMessages, importedChats, importedLines, importedView, isImportedChat, hasRestored, listImports, missingImports, moveImport, previewImport, restoreBackup, runImport, withImports, withRestored } from "./imports.js";
import { backupNameOf, fileNameOf, makeBackup, toLineTxt } from "./export.js";
import { archiveFrom, latest, searchArchive } from "./search.js";
import { checkCommand } from "./request.js";
import { loadVip, saveVip, stateHidden, writeStateFile } from "./state-file.js";
import { confirmExport, exportForDownload, exportHeld, limitRefetch, lockVault, openVault, remembered, requireVault, vaultState } from "./vault.js";
import { finishMigration } from "./vault-migrate.js";
import { readVault, VaultError } from "./vault-store.js";
import { squareChats, squarePage } from "./square.js";
import { activityPayload, apnsPush, voipPush, type ApnsConfig, type PushDevice } from "./apns.js";
import { isVip, MAC_REPLY_BUTTON, macAlertArgs, setVip, vipAlertArgs, vipList } from "./vip.js";

const RESYNC_MS = 60_000;      // 定期跟伺服器對齊未讀數
const SQUARE_MS = 10_000;      // OpenChat 只能自己拉，理由見 line.ts squareMessages()

// 每產生一次 QR 就換一個檔名。路徑不變的話 UI 端得自己想辦法讓圖片重載，
// 那正是先前 QR 顯示不出來的原因；換檔名讓「路徑變了」自然觸發重載。
let qrSeq = 0;
function nextQrPath() { return join(STATE_DIR, `qr-${++qrSeq}.png`); }

// idle = 沒有可用的快取憑證，等人主動要求 QR 登入。
type LoginStatus = "starting" | "idle" | "qr" | "pin" | "ok" | "error";

interface State {
  me: { mid: string; displayName: string } | null;
  updatedAt: number;
  login: { status: LoginStatus; qrPng?: string; url?: string; pin?: string; error?: string };
  chats: (Chat & { lastText: string; lastFrom: string })[];
  /** VIP 還沒被讀的訊息，舊到新。畫面上要一直看得到，直到那個聊天室被讀了為止。 */
  vip: VipAlert[];
  /** 離線太久、伺服器上已經沒有而補不回來的區間。 */
  missing: Missing[];
}

interface VipAlert {
  id: string;
  chat: string;
  /** 聊天室名稱 */
  name: string;
  /** 發話者（一對一時跟 name 一樣） */
  from: string;
  /** 發話者的大頭貼（本機路徑）。是事後補上的（要抓圖），也可能一直沒有。 */
  avatar?: string;
  text: string;
  time: number;
}

/** 離線期間漏掉、還沒補完的部分。restore() 才讀，登入一定在那之後。 */
let backlog: Backlog;
/** 上次留下的東西讀回來了沒。加密開著時要先拿到鑰匙；還沒讀回來就不能寫，會蓋掉。 */
let restored = false;
/** 上次還沒讀的提醒讀回來了沒。暫時讀不到時，每次寫 state 再試一次。 */
let vipLoaded = false;
/** 等鑰匙時叫醒 begin() 的等待。 */
let wake: (() => void) | undefined;
let opening: ReturnType<typeof openVault>;
/** 啟動時的補加密做完了沒。之前有人按登入就先記著，做完才登入。 */
let migrated = false;
let wantLogin = false;
let doneMigrating = () => {};
/** 撤回、放回、刪掉批次要等補加密做完：不然補加密可能替剛刪掉的那批又留一份明文備份。 */
const migration = new Promise<void>((resolve) => { doneMigrating = resolve; });
/** 等補加密最多多久。等不到就請人稍後再試，而且這個指令不再執行：送指令的可能早就放棄了。 */
const MIGRATION_WAIT_MS = Number(process.env.ENIL_TEST_MIGRATION_WAIT_MS) || 10_000;
// 補加密時重拿鑰匙最多等多久，不然保管處一直不回，補加密和登入都會卡住
limitRefetch(Number(process.env.ENIL_TEST_KEY_WAIT_MS) || 15_000);
const afterMigration = async <T>(run: () => T): Promise<T> => {
  requireVault();
  let timer: NodeJS.Timeout | undefined;
  const ready = await Promise.race([migration.then(() => true), new Promise<boolean>((resolve) => { timer = setTimeout(resolve, MIGRATION_WAIT_MS, false); })]);
  clearTimeout(timer);
  if (!ready) throw new Error("正在補轉加密，請稍後再試");
  return run();
};

let state: State = {
  me: null,
  updatedAt: 0,
  login: { status: "starting" },
  chats: [],
  vip: [],
  missing: [],
};
let line: Line | undefined;
/** macOS 開著的 VIP 對話框，一個聊天室一個（見 macAlert）。writeState 會用到，所以宣告在這。
 *  值是 undefined 表示還在抓大頭貼、對話框還沒開。 */
const macAlerts = new Map<string, ChildProcess | undefined>();

function writeState() {
  state.updatedAt = Date.now();
  if (restored) restoreVip();
  // VIP 提醒留到那個聊天室被讀了為止 —— 不管是在這台、在手機上讀的（resync 會把 unread
  // 對齊成 0），都算。每次寫 state 都順手清，不必在每個會動 unread 的地方各寫一次。
  // 聊天室清單還沒拿到（剛啟動、還沒登入）時不篩：那時誰都是 0 未讀，會把讀回來的提醒全清掉。
  if (state.chats.length) {
    state.vip = state.vip.filter((a) => (state.chats.find((c) => c.mid === a.chat)?.unread ?? 0) > 0);
  }
  // macOS 的對話框跟著一起收：讀過（或那則被收回）就關掉，跟 omarchy 的大卡片一樣。
  for (const [chat, dialog] of macAlerts) if (!state.vip.some((a) => a.chat === chat)) dialog?.kill();
  try {
    writeStateFile(state);
  } catch (err) {
    // Windows：別的程式一直開著 state.json 就換不掉。少更新一次，下次再寫，不能拖垮 daemon。
    if (!IS_WINDOWS) throw err;
    console.warn("state.json 這次沒寫成：", (err as Error).message);
  }
  if (vipLoaded) {
    try {
      saveVip(state.vip);
    } catch (err) {
      console.warn("還沒讀的提醒這次沒存成：", (err as Error).message);
    }
  }
  syncActivities();
}

const QRENCODE_HINT = "沒裝 qrencode（Arch: pacman -S qrencode、Debian/Ubuntu: apt install qrencode、macOS: brew install qrencode）";

// QR 網址是活的憑證 —— 掃到的人就能登入這個帳號。先用 0600 建檔再讓 qrencode
// 覆寫（-o 會 truncate、保留權限），避免「先產生後改權限」中間那段可讀的空窗。
//
// qrencode 是外部指令、不是 npm 依賴，沒裝就是產不出 PNG。以前失敗照樣回傳路徑，
// state.json 於是指向一個 0 byte 的檔案 —— headless 第一次登入看起來「有 QR」卻掃不動，
// 而且完全不知道為什麼。現在失敗就把檔案刪掉、回 undefined，讓上層講清楚。
function writeQrPng(url: string): Promise<string | undefined> {
  const path = nextQrPath();
  return new Promise((resolve) => {
    try {
      closeSync(openSync(path, "w", 0o600));
      chmodSync(path, 0o600);
    } catch { /* 建不出來就讓 qrencode 自己建 */ }
    execFile("qrencode", ["-o", path, "-s", "6", "-m", "2", url], (err) => {
      if (!err) return resolve(path);
      rmSync(path, { force: true }); // 別留下 0 byte 的假 QR
      console.error(
        (err as NodeJS.ErrnoException).code === "ENOENT"
          ? `❌ ${QRENCODE_HINT}，QR PNG 產不出來`
          : `❌ qrencode 失敗：${err.message}`,
      );
      resolve(undefined);
    });
  });
}

function clearQr() {
  try {
    for (const f of readdirSync(STATE_DIR)) {
      if (f.startsWith("qr-") && f.endsWith(".png")) rmSync(join(STATE_DIR, f), { force: true });
    }
  } catch { /* 本來就沒有 */ }
}

// ------------------------------------------------------------------ 指令

/** 這一版多了哪些功能，用戶端靠它決定要不要顯示，不必試了再猜錯誤文字。只在 state 的回應裡，不寫進 state.json。 */
const FEATURES = ["search", "archive", "squareChats", "official", "import"];

/** 從存檔找不到東西、而存檔又有解不開的行：不能當成真的沒有。 */
function sure<T>(found: T[]): T[] {
  if (!found.length && unreadableLines()) throw new VaultError("locked", `存檔有 ${unreadableLines()} 行加密過但解不開，沒辦法確定是不是真的沒有`);
  return found;
}

const handlers: Record<string, (line: Line, req: any) => Promise<unknown>> = {
  async state(_line, req) {
    // 互動介面順便回報「使用者現在正盯著哪個聊天室」（null = 沒有）。只有 VIP 提醒用得到：
    // 正在看的那個不必再彈。帶期限是因為介面可能沒道別就消失（當掉、終端機被關）。
    if ("viewing" in req) {
      viewing = req.viewing ? { chat: String(req.viewing), until: Date.now() + VIEWING_TTL_MS } : undefined;
      if (!req.sealed) warnOldTui();
    }
    return { ...state, features: FEATURES, vault: vaultState() };
  },
  /** 用開機密碼保管鑰匙時，由人輸入密碼。 */
  async unlock(_line, req) {
    // 別種保管方式不用輸入密碼，也不該多留一份鑰匙在記憶體檔案
    if (readVault()?.store !== "passphrase") throw new Error("這台不是用開機密碼保管鑰匙，不用解鎖");
    const failed = await openVault({ passphrase: String(req.passphrase ?? ""), remember: req.remember !== false });
    if (failed) throw failed;
    wake?.();
    return { remembered: remembered() };
  },
  /** 清掉手上的鑰匙，結束並交給 systemd 重開：重開後停在等待解鎖。登入中的連線與記憶體裡的內容一起放掉。 */
  async lock() {
    lockVault();
    closing = true; // 之後的請求一律拒絕，回應寫完就結束（onConn）
    return { locked: true };
  },
  /** 把金鑰備份到檔案。path 是這台電腦上的完整路徑。download：不寫檔，回內容與確認編號（給網頁下載）。 */
  async "export-key"(_line, req) {
    if (req.download === true) return exportForDownload(String(req.passphrase ?? ""));
    await exportHeld(String(req.path ?? ""), String(req.passphrase ?? ""));
    return { exported: true };
  },
  /** 網頁下載的備份檔已經完整存下來：這時才記「已備份」。 */
  async "export-key-confirm"(_line, req) {
    await confirmExport(String(req.confirm ?? ""));
    return { confirmed: true };
  },
  async login() {
    if (line) return { status: "ok" };
    requireVault();
    if (!migrated) wantLogin = true; // 存檔還在補加密，登入後馬上會寫，做完再開始
    else void startLogin(true);
    return { status: "starting" };
  },
  async chats(line, req) {
    // 只回覆，不寫 state —— 呼叫端給的 limit 是它自己的需求，
    // 拿截斷後的清單覆蓋共用狀態會讓 state.json 憑空少掉聊天室。
    const all = await line.chats(req.limit ?? 30);
    // lastText / lastFrom 只存在於 daemon 的 state（listen() 收到訊息時填的），
    // line.chats() 不會有。帶上去，呼叫端才不用為了看預覽對每個 mid 再讀一次。
    // state 只保留最近 50 個，之外的就沒有預覽。
    const preview = new Map(state.chats.map((c) => [c.mid, c]));
    const enriched = all.map((c) => {
      const p = preview.get(c.mid);
      return { ...c, lastText: p?.lastText ?? "", lastFrom: p?.lastFrom ?? "" };
    });
    const q = String(req.query ?? "").trim().toLowerCase();
    if (!q) return enriched;
    // 跟面板搜尋同一套規則：比對名稱、不分大小寫。
    return enriched.filter((c) => String(c.name || c.mid).toLowerCase().includes(q));
  },
  async settings(line) {
    return await line.settings();
  },
  async setNotifyWithSub(line, req) {
    if (typeof req.value !== "boolean") throw new Error("value 要是 true 或 false");
    return { notificationDisabledWithSub: await line.setNotifyDisabledWithSub(req.value) };
  },
  async squareHistory(line, req) {
    if (!req.chat) throw new Error("缺 chat（squareChatMid，m 開頭）");
    return await line.squareHistory(String(req.chat), req.count ?? 20);
  },
  async squares() {
    if (!line) throw new Error("還沒登入");
    return await line.squares();
  },
  async squareChats(line) {
    return sure(squareChats(withRestored(readArchive()), line.squareChats())).map(({ last, ...c }) =>
      last ? { ...c, lastTime: last.time, lastText: previewOf(last), lastFrom: last.fromName } : c);
  },
  async squareRead(line, req) {
    const chat = String(req.chat ?? "");
    if (!chat.startsWith("m")) throw new Error("缺 chat（squareChatMid，m 開頭）");
    const recent = await line.squareRecent(chat);
    const before = req.before === undefined ? undefined : String(req.before);
    const lines = withRestored(readArchive());
    const view = importedView(chat);
    view?.serve(recent);
    return sure(squarePage(view ? view.sync(lines).list() : latest(lines), recent, chat, req.count ?? 20, before, (id) => line.timeOf(id) !== undefined));
  },
  async history(line, req) {
    /** 有沒有從備份還原的訊息。讀不了就當沒有：跟下面的 archiveLines 一樣，LINE 給的照樣要能看。 */
    const restoredIn = (chat: string) => { try { return hasRestored(chat); } catch { return false; } };
    if (!req.chat) throw new Error("缺 chat");
    const chat = String(req.chat);
    const count = req.count ?? 20;
    const separate = isImportedChat(chat);
    const msgs = separate ? [] : await line.history(chat, count, req.before);
    // 往前翻頁不該動已讀狀態。標已讀只看伺服器給的，下面 archive 補的不算。
    if (req.markRead && !req.before && !separate) {
      // 打開某聊天室就等於看過了。讀不到歷史的聊天室也要能清未讀，
      // 所以 lastMessageId 交給 line.markRead 用錨點決定。
      await line.markRead(chat, msgs.length ? msgs[msgs.length - 1].id : undefined);
      const row = state.chats.find((c) => c.mid === chat);
      if (row) { row.unread = 0; writeState(); }
    }
    // 伺服器給不滿（只留約兩週、或翻到底了）：從自己存的 archive 補更舊的。
    // 有匯入的聊天室，落在這一頁期間的也要一起給。
    const view = importedView(chat);
    // 從備份還原的訊息可能落在 LINE 給的這一頁中間，那時也要合在一起排
    if (msgs.length >= count && !view && !restoredIn(chat)) return msgs;
    view?.serve(msgs);
    const before = req.before === undefined ? undefined : String(req.before);
    let lines = archiveLines();
    try { lines = withRestored(lines); } catch { /* 跟 archiveLines 一樣：讀不了也要能看 LINE 給的 */ }
    return sure(historyPage(view ? view.sync(lines).list() : roomOf(lines, chat), msgs, count, before, line.timeOf(before ?? "")));
  },
  async search(_line, req) {
    return { ...searchArchive(withImports(readArchive(), req.chat), String(req.query ?? ""), req.chat, req.limit), unreadable: unreadableLines() || undefined };
  },
  async archive(_line, req) {
    const lines = readArchive();
    const own = archiveFrom(lines, req.chat, req.since);
    return { lines: req.imported ? [...own, ...importedLines(lines, req.chat, req.since)] : own, unreadable: unreadableLines() || undefined };
  },
  // 匯入官方 LINE 的 txt，見 imports.ts。預覽不寫任何檔案。
  importPreview: previewImport,
  importRun: runImport, // 會寫檔的匯入要登入，登入又等補加密做完，所以不會跟補加密交錯
  importEdit: editImport,
  importUploadStart: async (_line, req) => uploadStart(req),
  importUploadChunk: async (_line, req) => uploadChunk(req),
  importUploadCancel: async (_line, req) => uploadCancel(req),
  async imports() { return listImports(); },
  importRemove: (_line, req) => afterMigration(() => moveImport(req.import, true)),
  importRestore: (_line, req) => afterMigration(() => moveImport(req.import, false)),
  importDelete: (_line, req) => afterMigration(() => deleteImport(req.import)),
  /** 「另外放」的聊天室。readOnly：不能對它傳訊息。 */
  async importedChats() { return importedChats(); },
  // 匯出與完整備份，見 export.ts。CLI 拿內容自己寫檔；download: true 是網頁用的，做好整份放記憶體，
  // 用 exportChunk 分段拿（export-download.ts）。只能在這台電腦用（request.ts）。
  async exportTxt(_line, req) {
    const chat = req.chat === undefined ? undefined : String(req.chat);
    if (req.download && chat === undefined) throw new Error("網頁匯出 txt 要指定一個聊天室；全部匯出請在電腦上用 cli.ts export --all");
    const t = req.download ? ticket() : 0;
    const names = new Map<string, string>([
      ...state.chats.map((c) => [c.mid, c.name] as [string, string]),
      ...importedChats().map((c) => [c.mid, c.name] as [string, string]),
      ...(line?.squareChats() ?? []).map((c) => [c.mid, c.name] as [string, string]),
    ]);
    const { chats, unreadable } = exportMessages(chat);
    if (req.download) {
      const c = [...chats][0];
      if (!c) throw new Error(unreadable ? "讀得到的訊息裡沒有可以匯出的" : "這個聊天室沒有存過的訊息");
      const name = names.get(c[0]) || c[0];
      return { ...offer(t, fileNameOf(name), toLineTxt(name, c[0].startsWith("u"), c[1])), total: c[1].length, unreadable: unreadable || undefined };
    }
    return { chats: [...chats].map(([mid, messages]) => ({ mid, name: names.get(mid) || mid, direct: mid.startsWith("u"), messages })), unreadable: unreadable || undefined };
  },
  // 等鑰匙時 state.me 還是空的：先講加密鎖著，不要說成沒登入過
  async exportBackup(_line, req) {
    requireVault();
    if (!state.me) throw new Error("這台還沒登入過 LINE，不知道是哪個帳號的資料。請先登入");
    const chat = req.chat === undefined ? undefined : String(req.chat);
    const me = state.me.mid;
    if (!req.download) return { meta: { account: me, chat: chat ?? null, created: Date.now() }, content: backupContent(chat) };
    const pass = req.passphrase;
    if (pass !== undefined && typeof pass !== "string") throw new Error("passphrase 要是字串");
    // 先拿號碼再排隊；輪到了才讀內容，做好再比一次號碼（export-download.ts）
    const t = ticket();
    return inTurn(t, async () => {
      const meta = { account: me, chat: chat ?? null, created: Date.now() };
      const text = await makeBackup(meta, backupContent(chat), pass);
      return { ...offer(t, backupNameOf(meta.created), text), encrypted: pass !== undefined };
    });
  },
  exportChunk: async (_line, req) => downloadChunk(req),
  async exportCancel(_line, req) {
    return downloadCancel(req);
  },
  // 會寫 imports/：跟撤回一樣要等補加密做完（afterMigration 先看鑰匙）
  importBackup: (_line, req) => afterMigration(() => {
    if (!state.me) throw new Error("這台還沒登入過 LINE，不知道要還原到哪個帳號。請先登入同一個帳號再還原");
    return restoreBackup(state.me.mid, { path: req.path, passphrase: req.passphrase === undefined ? undefined : String(req.passphrase), preview: Boolean(req.preview) });
  }),
  async download(line, req) {
    // 用 messageId 而不是 id：請求信封本身有一個對帳用的 id，
    // 兩個都叫 id 會互相覆蓋，回應就對不回原本的請求。
    const mid = req.messageId;
    if (!mid) throw new Error("缺 messageId");
    return { path: await line.download(String(mid), Boolean(req.preview)) };
  },
  async send(line, req) {
    if (!req.chat || !req.text) throw new Error("缺 chat 或 text");
    // mentions：[{ mid, start, end }]，start／end 是 text 的 JS 字串索引（UTF-16）。
    const mentions = Array.isArray(req.mentions)
      ? req.mentions.map((x: any) => ({ mid: String(x.mid), start: Number(x.start), end: Number(x.end) }))
      : undefined;
    await line.send(req.chat, req.text, mentions);
    return { sent: true };
  },
  async unsend(line, req) {
    if (!req.messageId) throw new Error("缺 messageId");
    await line.unsend(String(req.messageId));
    return { unsent: true };
  },
  async react(line, req) {
    if (!req.messageId || !req.type) throw new Error("缺 messageId 或 type");
    await line.react(String(req.messageId), String(req.type));
    return { reacted: true };
  },
  async sendSticker(line, req) {
    if (!req.chat || !req.sticker) throw new Error("缺 chat 或 sticker");
    const { id, pkg, ver } = req.sticker;
    await line.sendSticker(String(req.chat), { id: String(id), pkg: String(pkg), ver: String(ver) });
    return { sent: true };
  },
  async stickerImage(line, req) {
    if (!req.id) throw new Error("缺 id");
    return await line.stickerImage(String(req.id)); // { path, animated }
  },
  async stickerPacks(line) {
    return await line.stickerPacks();
  },
  async contacts(line) {
    return await line.contacts();
  },
  async members(line, req) {
    if (!req.chat) throw new Error("缺 chat");
    return await line.members(String(req.chat));
  },
  async sendFile(line, req) {
    if (!req.chat || !req.path) throw new Error("缺 chat 或 path");
    // shell 不會幫我們展開 ~，使用者卻一定會這樣打。
    const path = expandHome(String(req.path));
    return await line.sendMedia(req.chat, path);
  },
  // 以下三個是給手機 app 的：它跟 daemon 不在同一台機器上，檔案路徑對它沒有意義。
  //
  // 媒體（頭像、縮圖、貼圖、download 的結果）的內容。path 是呼叫端給的，
  // 所以只給媒體快取裡的東西，不擋就是任意讀檔。
  async file(_line, req) {
    const path = realpathSync(String(req.path ?? ""));
    if (!path.startsWith(realpathSync(MEDIA_DIR) + sep)) throw new Error("只能讀媒體快取裡的檔案");
    // ponytail: 整個檔案 base64 塞進一行。圖片沒問題，大影片會吃記憶體；常用到再做分段。
    if (statSync(path).size > FILE_MAX) throw new Error("檔案太大，手機上不給看");
    return { b64: readFileSync(path).toString("base64") };
  },
  // sendFile 的遠端版：內容跟著請求來。先落地成檔案再走同一條 sendMedia。
  async sendData(line, req) {
    if (!req.chat || !req.b64) throw new Error("缺 chat 或 b64");
    // 檔名是呼叫端給的，只留安全字元，不能讓它變成路徑。放進自己的目錄是為了保住檔名：
    // 對方看到的檔名就是 basename。
    const name = basename(String(req.name ?? "file")).replace(/[^\w.-]/g, "_") || "file";
    const dir = join(MEDIA_DIR, `upload-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    try {
      writeFileSync(join(dir, name), Buffer.from(String(req.b64), "base64"), { mode: 0o600 });
      return await line.sendMedia(String(req.chat), join(dir, name));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  // VIP 名單。帶 chat 就是設定或取消（on），不帶就只是讀。
  async vip(_line, req) {
    return req.chat ? setVip(String(req.chat), Boolean(req.on)) : vipList();
  },
  async "push-register"(_line, req) {
    const token = String(req.token ?? "");
    if (!/^[0-9a-f]{64,200}$/.test(token)) throw new Error("token 格式不對");
    // start／activity 是 Live Activity 的兩種 token，app 拿到就一起報上來；沒有就不給。
    const hex = (v: unknown) => (typeof v === "string" && /^[0-9a-f]{64,400}$/.test(v) ? v : undefined);
    pushDevices = [
      ...pushDevices.filter((d) => d.token !== token),
      { token, sandbox: Boolean(req.sandbox), start: hex(req.start), activity: hex(req.activity) },
    ];
    savePushDevices();
    // 卡片的 token 可能是剛拿到的（遠端啟動之後 app 才被叫起來回報），把最新內容補上去。
    syncActivities(true);
    return { registered: true };
  },
};

const FILE_MAX = 64 * 1024 * 1024;

// ------------------------------------------------------------------ 手機推播
//
// VIP 訊息除了桌面的彈窗，也打一通 VoIP 推播給手機，那邊用 CallKit 跳出來電畫面。
// 要有 apns.json 才會動；沒有的話手機只在 app 開著時看得到提醒。

function loadApns(): ApnsConfig | undefined {
  if (!existsSync(APNS_FILE)) return undefined;
  try {
    const c = JSON.parse(readFileSync(APNS_FILE, "utf8"));
    return { keyId: String(c.keyId), teamId: String(c.teamId), bundleId: String(c.bundleId), key: readFileSync(String(c.keyFile), "utf8") };
  } catch (err) {
    console.warn("apns.json 讀不了，手機推播停用：", (err as Error).message);
    return undefined;
  }
}
const apns = loadApns();
let pushDevices: PushDevice[] = [];
try { pushDevices = JSON.parse(readFileSync(PUSH_DEVICES_FILE, "utf8")); } catch { /* 還沒有手機登記過 */ }

/** 同一個聊天室多久內不打第二通。只記在記憶體：重啟後第一則會再響一次，那是對的。 */
const RING_COOLDOWN_MS = 60_000;
const lastRing = new Map<string, number>();

function savePushDevices() {
  writeFileSync(PUSH_DEVICES_FILE, JSON.stringify(pushDevices), { mode: 0o600 });
}

// Live Activity：鎖定畫面上一張卡片（手錶也看得到），顯示最新一則 VIP 提醒，留到讀掉為止。
// 跟 state.vip 對齊：有提醒就要有卡片，沒提醒就收掉。writeState 每次都會來問，所以用簽章擋掉沒變的。
let activitySig = "";
/** 已經送過「遠端啟動」、還在等 app 回報卡片 token 的手機。等的期間不能再啟動一次，會變兩張。 */
const starting = new Set<string>();

function syncActivities(force = false) {
  if (!apns || !restored) return; // 提醒還沒讀回來，不能當成讀完了而把卡片收掉
  const sig = state.vip.map((a) => a.id).join(",");
  if (!force && sig === activitySig) return;
  // 提醒變多才出聲；變少（讀掉一部分）或只是補內容就安靜更新。
  const louder = !force && state.vip.length > (activitySig ? activitySig.split(",").length : 0);
  activitySig = sig;
  const last = state.vip[state.vip.length - 1];
  const card = last
    ? { chat: last.chat, name: last.name === last.from ? last.name : `${last.name} · ${last.from}`, text: last.text, count: state.vip.length }
    : { chat: "", name: "", text: "", count: 0 };
  for (const device of pushDevices) {
    const send = (token: string, event: "start" | "update" | "end") =>
      apnsPush(apns, device.sandbox, token, "liveactivity", activityPayload(event, card, louder)).then(({ status, body }) => {
        if (status === 200) return console.log(`🪧 Live Activity ${event}：${card.name || "收起"}`);
        console.warn(`Live Activity ${event} 被拒：`, status, body);
        // token 失效（卡片被滑掉、app 被移除）：忘掉它，下次從頭來。
        if (status === 410 || /BadDeviceToken|Unregistered/.test(body)) {
          if (event === "start") device.start = undefined; else device.activity = undefined;
          starting.delete(device.token);
          savePushDevices();
        }
      }).catch((err) => console.warn("Live Activity 推不出去：", (err as Error).message));

    if (!last) {
      starting.delete(device.token);
      if (device.activity) {
        void send(device.activity, "end");
        device.activity = undefined;
        savePushDevices();
      }
    } else if (device.activity) {
      starting.delete(device.token);
      void send(device.activity, "update");
    } else if (device.start && !starting.has(device.token)) {
      // ponytail: app 沒被系統叫起來回報 token 的話，這張卡片之後更新不到、也收不掉，
      // 要等使用者開 app（app 會自己收）。常發生的話改成每則都重新啟動。
      starting.add(device.token);
      void send(device.start, "start");
    }
  }
}

function ringPhones(payload: { chat: string; name: string; text: string }) {
  if (!apns) return;
  for (const device of pushDevices) {
    voipPush(apns, device, payload).then(({ status, body }) => {
      if (status === 200) return console.log(`📞 已打給手機：${payload.name}`);
      console.warn("手機推播被拒：", status, body);
      // 410 = app 被移除或 token 換了。留著只會每次都失敗；app 下次連上會重新登記。
      if (status === 410) {
        pushDevices = pushDevices.filter((d) => d.token !== device.token);
        savePushDevices();
      }
    }).catch((err) => console.warn("手機推播發不出去：", (err as Error).message));
  }
}

function mergeChats(chats: Chat[]) {
  const old = new Map(state.chats.map((c) => [c.mid, c]));
  state.chats = chats.map((c) => ({
    ...c,
    lastText: old.get(c.mid)?.lastText ?? "",
    lastFrom: old.get(c.mid)?.lastFrom ?? "",
  }));
}

const PREVIEW_FILL = 15;   // 啟動時補幾個聊天室的預覽

/**
 * lastText / lastFrom 只在收到訊息時才填，所以 daemon 重啟後全是空的 ——
 * 直到有人說話為止。啟動後補抓最近幾個聊天室的最後一則。
 * 不 await：daemon 先開始服務，預覽幾秒後自己補上。
 */
async function fillPreviews() {
  const targets = state.chats.slice(0, PREVIEW_FILL).filter((c) => !c.lastText);
  await Promise.all(targets.map(async (c) => {
    try {
      const msgs = await line!.history(c.mid, 1);
      const m = msgs[msgs.length - 1];
      if (!m) return;
      c.lastText = previewOf(m);
      c.lastFrom = m.fromName;
    } catch { /* 讀不到歷史的聊天室就留白 */ }
  }));
  writeState();
}

/** 聊天室清單要顯示的一行預覽。跟面板的 bodyText 同一套規則。 */
function previewOf(m: Msg): string {
  if (m.decryptFailed) return "[E2EE 解密失敗]";
  if (m.text) return m.text;
  if (m.altText) return m.altText;   // FLEX / RICH 的純文字備援
  return `[${m.contentType}]`;
}

/**
 * 存檔。LINE 對次要裝置只保留約兩週的歷史，超過就 getPreviousMessages 回 0 則 ——
 * 不是錯誤，是伺服器真的沒有了。daemon 是所有新訊息的必經之路，在這裡落地，
 * 之後就只增不減。追不回過去，只能從開始存的那天算起。
 *
 * ponytail: 單一檔案、不輪替、不去重。重連時同一則可能寫兩次，讀的人用 id 去重；
 * 檔案大到不好處理再按月切。
 */
function archive(m: Msg): boolean {
  let data: string;
  try {
    data = appendArchive(m);
  } catch (err) {
    console.warn("存檔失敗：", (err as Error)?.message ?? err);
    return false;
  }
  for (const [sock, chat] of followers) {
    if (chat && chat !== m.chat) continue;
    try { sock.write(JSON.stringify({ event: "archive", data }) + "\n"); } catch { /* 送不到不影響存檔 */ }
  }
  return true;
}

/** 編輯版已經存過的訊息 id。補抓回來的是原文，再存一次會蓋過編輯後的內容。 */
const edited = new Set<string>();
/** 存補抓來的訊息。存不進去回 false。 */
const keep = (m: Msg) => edited.has(m.id) || archive(m);

/**
 * 收到一則訊息（推送來的，或對帳時補抓的）。
 * caughtUp：對帳補抓的。那時聊天室的未讀已經跟伺服器對齊過了，不能再加一次。存不進去就回 false，
 * 當成沒收到，下次再補。
 */
function onIncoming(m: Msg, caughtUp = false): boolean {
  if (seen.has(m.id)) return true; // 推送與對帳可能交出同一則
  if (caughtUp && !keep(m)) return false;
  seen.add(m.id);
  if (m.time >= (known.get(m.chat)?.time ?? 0)) known.set(m.chat, { time: m.time, id: m.id });
  if (!caughtUp) {
    lastPushAt = Date.now();
    archive(m);
  }
  const chat = state.chats.find((c) => c.mid === m.chat);
  const text = previewOf(m);
  if (chat) {
    chat.lastText = text;
    chat.lastFrom = m.fromName;
    chat.lastTime = m.time;
    // ponytail: 未讀在本機累加，每 RESYNC_MS 跟伺服器對齊一次。
    if (m.from !== state.me?.mid && !caughtUp) chat.unread += 1;
  } else {
    // 沒在清單裡的聊天室（例如剛被加進新群）—— 下次 resync 會補上完整資訊。
    state.chats.unshift({
      mid: m.chat, type: "GROUP", name: m.chat.slice(0, 10),
      unread: m.from === state.me?.mid ? 0 : 1, lastTime: m.time,
      lastText: text, lastFrom: m.fromName,
    });
  }
  state.chats.sort((a, b) => b.lastTime - a.lastTime);

  // VIP：除非使用者正盯著那個聊天室，否則留一筆提醒。要在 writeState 之前，才會跟著寫出去。
  // VIP 的訊息、或有人 @ 我：除非正盯著那個聊天室，否則留一筆提醒（同一個大彈窗）。
  const mentionsMe = !!state.me && !!m.mentions?.includes(state.me.mid);
  if (m.from !== state.me?.mid && (isVip(m.chat) || mentionsMe)) {
    const watching = viewing && viewing.chat === m.chat && Date.now() < viewing.until;
    // 沒提醒的原因從外面看不出來（手機沒響是沒打、還是打了沒到？），所以留一行。
    if (watching) console.log(`VIP 訊息，但有介面回報正在看那個聊天室，不提醒：${chat?.name ?? m.fromName}`);
    if (!watching) {
      // 手機：同一個聊天室剛響過就先不響，連發十則不該來十通電話；隔一陣子的新訊息要再響。
      const ring = Date.now() - (lastRing.get(m.chat) ?? 0) > RING_COOLDOWN_MS;
      raiseVip({ id: m.id, chat: m.chat, name: chat?.name ?? m.fromName, from: m.fromName, text, time: m.time }, m.from, ring);
    }
  }

  writeState();
  // 推給訂閱者。OpenChat 不走 onIncoming，推的是另一個事件 square-message。
  push("message", m);
  return true;
}

/** VIP 提醒：手機響（ring）、留一筆給卡片與 Live Activity、桌面彈窗。訊息與來電共用。 */
function raiseVip(alert: VipAlert, fromMid: string, ring: boolean) {
  const { chat, name, from, text } = alert;
  if (ring) {
    lastRing.set(chat, Date.now());
    ringPhones({ chat, name: name === from ? name : `${name} · ${from}`, text });
  }
  state.vip = [...state.vip, alert].slice(-VIP_ALERTS_MAX);
  // 推送來的訊息不帶大頭貼，另外抓。抓到再寫一次 state，彈窗（omarchy 的卡片、mac 的對話框）都用它。
  const avatar = line ? line.avatar(fromMid).catch(() => undefined) : Promise.resolve(undefined);
  void avatar.then((path) => {
    if (path && state.vip.includes(alert)) { alert.avatar = path; writeState(); }
  });
  if (stateHidden() || !hasOverlay()) alertVip(chat, name, from, text, avatar);
}

/**
 * VIP 打來：跟 VIP 訊息同一條路。不看冷卻（剛傳「等下打給你」接著打來，還是要響），
 * 也不看「正在看那個聊天室」—— 這裡接不了電話，盯著聊天室也該知道有人在打。
 * 非 VIP 的來電只記一行：主手機上的官方 LINE 本來就會響。
 */
function onCallOp(_type: string, op: any) {
  const caller = callerOf(op, state.me?.mid);
  if (!caller) return;
  const name = state.chats.find((c) => c.mid === caller)?.name ?? caller.slice(0, 10);
  if (!isVip(caller)) return void console.log(`來電（不是 VIP，不提醒）：${name}`);
  console.log(`📞 VIP 來電：${name}`);
  raiseVip({ id: `call-${op.createdTime ?? Date.now()}`, chat: caller, name, from: name, text: "📞 來電", time: Date.now() }, caller, true);
  writeState();
}

// ------------------------------------------------------------------ 事件統計
//
// 觀察用：LINE 實際推了哪些 Operation 類型給這台次要裝置、各幾次。起因是想知道
// 「對方正在輸入」（NOTIFIED_TYPING）伺服器到底會不會送 —— 官方 App 不顯示這個，協定裡卻有。
// 累計寫進 state 目錄的 op-stats.json（跨重啟累加），第一次見到的類型另外記一行 log。
// 看結果：jq . ~/.local/state/enil/op-stats.json；journalctl --user -u enil | grep 事件類型

const OP_STATS_FILE = join(STATE_DIR, "op-stats.json");
const OP_STATS_FLUSH_MS = 10 * 60_000;
let opCounts: Record<string, number> = {};
let opFirstSeen: Record<string, string> = {};
try {
  const saved = JSON.parse(readFileSync(OP_STATS_FILE, "utf8"));
  opCounts = saved.counts ?? {};
  opFirstSeen = saved.firstSeen ?? {};
} catch { /* 第一次跑 */ }
let opDirty = false;

function tallyOp(type: string, op: any) {
  if (!(type in opCounts)) {
    opFirstSeen[type] = new Date().toISOString();
    console.log(`新的事件類型：${type}`);
  }
  opCounts[type] = (opCounts[type] ?? 0) + 1;
  opDirty = true;
  // 要找的就是這個：出現就馬上記，連同聊天室（只記 mid 前幾碼，不記內容）。
  if (type === "NOTIFIED_TYPING") {
    console.log(`事件類型 NOTIFIED_TYPING：param1=${String(op?.param1 ?? "").slice(0, 6)}… param2=${String(op?.param2 ?? "").slice(0, 6)}…`);
  }
}

function flushOpStats() {
  if (!opDirty) return;
  opDirty = false;
  try {
    const tmp = `${OP_STATS_FILE}.tmp`;
    writeFileSync(tmp, JSON.stringify({ updatedAt: new Date().toISOString(), counts: opCounts, firstSeen: opFirstSeen }, null, 2));
    renameSync(tmp, OP_STATS_FILE);
  } catch (err) {
    console.warn("事件統計存不了：", (err as Error)?.message ?? err);
  }
}
setInterval(flushOpStats, OP_STATS_FLUSH_MS);

/** 推一個事件給所有訂閱者：一行 { event, data }。 */
function push(event: string, data: unknown) {
  const line_ = JSON.stringify({ event, data }) + "\n";
  for (const sock of subscribers) sock.write(line_);
}

/** 已讀、收回、表情、編輯：轉給訂閱者；會影響 state 的（手機上讀了、收回）順手更新。 */
function onChatEvent(ev: ChatEvent) {
  switch (ev.kind) {
    case "chat-read": {
      // 在手機上讀了：未讀歸零。writeState 會順便把那個聊天室的 VIP 提醒拿掉。
      const chat = state.chats.find((c) => c.mid === ev.chat);
      if (chat && chat.unread) { chat.unread = 0; writeState(); }
      return push("chat-read", { chat: ev.chat });
    }
    case "unsend":
      // 收回的訊息不該還掛在 VIP 彈窗上。存檔不動：那是你自己的紀錄。
      if (state.vip.some((a) => a.id === ev.messageId)) {
        state.vip = state.vip.filter((a) => a.id !== ev.messageId);
        writeState();
      }
      return push("unsend", { chat: ev.chat, messageId: ev.messageId });
    case "edit":
      // 同一個 id 再存一筆，就是編輯後的版本
      if (archive(ev.msg) && !ev.msg.decryptFailed) edited.add(ev.msg.id);
      return push("edit", ev.msg);
    default:
      return push(ev.kind, ev);
  }
}

const VIP_ALERTS_MAX = 20;

/**
 * 有沒有東西正在把 state.vip 畫成大彈窗。有的話就不另外發系統通知，不然同一則訊息會跳兩個。
 *
 * 畫彈窗的一方（omarchy 外掛）要自己回報：彈窗真的載起來時，每分鐘碰一次 state 目錄的
 * overlay-ok。這裡看它的修改時間 —— 外掛沒裝、彈窗載入失敗（例如某版 omarchy 少了用到的元件）、
 * shell 掛了，檔案都會停止更新，就退回系統通知。以前只看外掛的檔案存不存在，外掛壞掉時
 * daemon 仍以為有彈窗，VIP 訊息變成哪裡都沒提醒（實際發生過）。
 */
const OVERLAY_BEAT = join(STATE_DIR, "overlay-ok");
const OVERLAY_STALE_MS = 150_000; // 外掛每 60 秒回報一次，兩次沒到就算不在
function hasOverlay(): boolean {
  try {
    return Date.now() - statSync(OVERLAY_BEAT).mtimeMs < OVERLAY_STALE_MS;
  } catch {
    return false;
  }
}

// 使用者正盯著的聊天室。介面每 10 秒回報一次，所以期限抓寬一點。
const VIEWING_TTL_MS = 25_000;
let viewing: { chat: string; until: number } | undefined;

let toldOldTui = false;
/** 舊版的 TUI 自己讀存檔，加密後會找不到。心跳沒有 sealed 只代表它沒回報版本，所以請人確認，一次啟動只講一次。 */
function warnOldTui() {
  if (toldOldTui || vaultState().status === "off") return;
  toldOldTui = true;
  const [title, text] = ["enil 的 TUI 可能太舊", "它沒有回報版本，可能讀不了加密過的存檔。請確認 TUI 是最新版。"];
  console.warn(`⚠️  ${title}：${text}`);
  const [cmd, args] = process.platform === "darwin"
    ? ["osascript", ["-e", `display notification "${text}" with title "${title}"`]] : ["notify-send", [title, text]];
  execFile(cmd as string, args as string[], () => { /* 發不出去的話 log 裡有 */ });
}

/**
 * 沒有大彈窗可用時的退路：一個不會自己消失的系統通知（大小由桌面決定，我們管不了）。
 * 由 daemon 發而不是介面發 —— 介面沒開、縮小、沒焦點的時候才是最需要它的時候。
 * Linux 用 notify-send，macOS 用 osascript 的對話框（見 macAlert）。
 */
let warnedNoNotify = false;
function alertVip(chat: string, chatName: string, fromName: string, preview: string,
                  avatar: Promise<string | undefined>) {
  if (process.platform === "darwin") return void macAlert(chat, chatName, fromName, preview, avatar);
  execFile("notify-send", vipAlertArgs(chatName, fromName, preview), (err) => {
    if (!err || warnedNoNotify) return;
    warnedNoNotify = true; // 沒裝的話每則都會失敗，講一次就好
    console.warn("VIP 提醒發不出去：", (err as NodeJS.ErrnoException).code === "ENOENT"
      ? "沒有 notify-send（libnotify）" : err.message);
  });
}

// 沒有大頭貼時的退路：LINE 的圖示，沒裝 LINE.app 就用系統的「資訊」圖示。
const MAC_FALLBACK_ICONS = [
  "/Applications/LINE.app/Contents/Resources/LINE.icns",
  "/System/Library/CoreServices/CoreTypes.bundle/Contents/Resources/AlertNoteIcon.icns",
];

/**
 * 每個聊天室最多一個對話框（macAlerts）：連發十則不該疊十個。對話框開著的期間，後面的訊息只進 state.vip。
 * 按「前往回覆」就寫 open-request，TUI 會打開那個聊天室（沒開著的話，下次啟動時開）。
 * 圖示是發話者的大頭貼；沒有（或讀不了）就照 MAC_FALLBACK_ICONS 的順序退。
 */
async function macAlert(chat: string, chatName: string, fromName: string, preview: string,
                        avatar: Promise<string | undefined>) {
  if (macAlerts.has(chat)) return;
  macAlerts.set(chat, undefined); // 先佔位：抓大頭貼的期間進來的同一聊天室訊息不能再開一個
  const icon = await avatar;
  // 抓圖的期間可能已經讀過了（writeState 清掉了提醒），那就不必開
  if (!state.vip.some((a) => a.chat === chat)) return void macAlerts.delete(chat);
  const icons = [icon ?? "", ...MAC_FALLBACK_ICONS].filter((p) => p && existsSync(p));
  const dialog = execFile("osascript", macAlertArgs(chatName, fromName, preview, icons), (err, stdout) => {
    macAlerts.delete(chat);
    if (err) {
      // 被 writeState 收掉的（聊天室讀過了）不算錯
      if (!dialog.killed) console.warn("VIP 提醒發不出去：", err.message);
      return;
    }
    if (stdout.trim() === MAC_REPLY_BUTTON) {
      writeFileSync(join(STATE_DIR, "open-request"), `${chat}\t${chatName}\n`);
    }
  });
  macAlerts.set(chat, dialog);
}

// ------------------------------------------------------------------ 對帳
//
// 推送可能「連線還在但不再送東西」，linejs 看不出來，enil 也就整個靜下來 —— 包括 VIP 提醒。
// 每次 resync 拿伺服器上各聊天室最後一則的時間，跟我們收到過的比：伺服器比較新、而且已經
// 過了推送該到的時間，就把那幾則補抓回來（照常存檔、推給介面、VIP 提醒）。
// 補抓本身就修好了漏掉的訊息；連續兩輪都要補、而推送那邊又好幾分鐘沒動靜，判定推送死了，
// 讓 systemd 重啟整個 daemon（同一個 process 裡重新 listen 不可靠，見 line.ts onTrouble）。

/**
 * 收到過的訊息 id。推送和對帳可能交出同一則。
 * ponytail: 跟存檔一樣全留在記憶體，只增不減。只留最近幾千個的話，補抓重翻舊頁會重複存。
 */
const seen = new Set<string>();
/** 各聊天室收到過的最後一則（推送來的、補抓的、或啟動時從存檔讀的）。 */
const known = new Map<string, Last>();
/** 推送最後一次交來訊息的時間。 */
let lastPushAt = Date.now();
/** 連續幾輪 resync 都有補抓。 */
let missRounds = 0;

/** 推送正常時，訊息應該在這段時間內到。比它新的先不算漏。 */
const PUSH_GRACE_MS = 20_000;
/** 一輪最多翻幾頁，一頁是一次 history 請求。提醒用的與 backfill 共用這個額度。 */
const CATCHUP_MAX_PAGES = 10;
/** backfill 一頁幾則。 */
const BACKFILL_COUNT = 50;

/** 啟動時用存檔當起點：daemon 停掉的那段時間進來的訊息，第一輪 resync 就會補回來。 */
function seedKnownFromArchive() {
  for (const line_ of archiveLines()) {
    if (!line_) continue;
    try {
      const m = JSON.parse(line_);
      const id = String(m.id);
      if (seen.has(id)) continue; // 編輯過的再存一筆，時間以第一筆為準
      seen.add(id);
      const time = Number(m.time) || 0;
      if (time >= (known.get(m.chat)?.time ?? 0)) known.set(m.chat, { time, id });
    } catch { /* 壞掉的一行 */ }
  }
}

/** 登入後第一次拿到聊天室清單時叫。 */
function noteOffline(latest: Latest[]) {
  const n = backlog.noteOffline(latest);
  if (n) console.log(`離線期間有 ${n} 個聊天室漏了訊息，開始補抓`);
}

/** 補離線期間漏掉的舊訊息，最多翻 max 頁。只進存檔：不提醒、不推給介面，不然幾天前的會被當成新訊息。 */
async function backfill(max: number, session: Line) {
  await backlog.run(max, {
    page: (chat, cursor) => {
      if (line !== session) throw new Error("連線換過了");
      return session.older(chat, cursor, BACKFILL_COUNT);
    },
    store: (msgs) => msgs.every((m) => {
      if (seen.has(m.id)) return true;
      if (!keep(m)) return false;
      seen.add(m.id);
      return true;
    }),
    nameOf: (chat) => session.nameOf(chat),
    pause: () => new Promise((resolve) => setTimeout(resolve, 1_000)),
  });
}

async function catchUp(session: Line) {
  const now = Date.now();
  const latest = session.latest(); // 全部的聊天室：電腦睡了幾天醒來，落後的可能排在很後面
  noteOffline(latest);
  backlog.note(latest.filter((l) => now - l.time > PUSH_GRACE_MS), known, seen);
  // 沒見過的聊天室（存檔裡沒有）：當作起點，不補 —— 不然第一次跑會把每個聊天室都抓一遍。
  for (const l of latest) if (!known.has(l.mid)) known.set(l.mid, { time: l.time, id: l.anchor.messageId, start: true });

  let missed = 0;
  let used = 0;
  const nameOf = (chat: string) => session.nameOf(chat);
  for (const gap of backlog.toRing(now - PUSH_GRACE_MS).slice(0, CATCHUP_MAX_PAGES)) {
    if (line !== session) return;
    used++;
    let msgs: Msg[];
    try {
      msgs = await session.history(gap.chat, 10);
    } catch (err) {
      console.warn("補抓失敗，晚點再試：", gap.chat.slice(0, 8), (err as Error)?.message ?? err);
      await backlog.fail(gap, false, nameOf);
      continue;
    }
    if (!msgs.length) { await backlog.fail(gap, true, nameOf); continue; }
    const { fresh, reached } = within(gap, msgs);
    const lost = fresh.filter((m) => !seen.has(m.id));
    const inList = () => state.chats.some((c) => c.mid === gap.chat);
    if (lost.length && !inList()) {
      // 排在前 50 名以後的：照伺服器給的放進清單。onIncoming 的預設值是給剛被加進的新群用的
      const name = await nameOf(gap.chat);
      const box = latest.find((l) => l.mid === gap.chat);
      if (!inList()) {
        state.chats.push({
          mid: gap.chat, type: box?.type ?? "GROUP", name, unread: box?.unread ?? 0, lastTime: gap.to, lastText: "", lastFrom: "",
        });
      }
    }
    if (!lost.every((m) => onIncoming(m, true))) return; // 存不進去：缺口留著，下一輪再來
    if (!gap.offline) missed += lost.length;
    backlog.rung(gap, reached); // 十則不夠接上的，剩下的交給 backfill
  }
  if (missed) console.warn(`推送漏了 ${missed} 則，已補抓`);

  missRounds = missed ? missRounds + 1 : 0;
  if (missRounds >= 2 && now - lastPushAt > 3 * 60_000) {
    restart("推送連續兩輪漏訊息，而且三分鐘沒收到任何推送");
  }
  await backfill(CATCHUP_MAX_PAGES - used, session);
}

/**
 * 被踢：伺服器說這台不再被授權（多半是在別台機器登入了 enil）。憑證已經沒用了，重開也一樣，
 * 所以不重開，停在「要重新登入」並把原因寫進 state，TUI 的登入畫面會顯示。
 * 可能從兩條路進來（linejs 的 "end"、或沒被接住的 NOT_AUTHORIZED_DEVICE），要能重複呼叫。
 */
/**
 * 收到「可能被踢了」的訊號。訊號不一定來自現在這個連線：被踢之後重新登入，舊連線殘留的
 * 事件、背景連線檢查的錯誤（linejs 沒接住，從 unhandledRejection 冒出來，分不出是哪個連線）
 * 都可能晚到。所以先拿現在的連線問伺服器一次，真的被拒才算被踢。
 * from：發出訊號的連線；跟現在的不同就直接忽略。
 */
async function onKickSignal(detail: string, from?: Line) {
  if (!line || (from && from !== line)) return;
  const current = line;
  if (await current.alive()) {
    console.warn("收到登出訊號，但現在的連線仍然有效（是舊連線殘留的），忽略：", detail);
    return;
  }
  if (line === current) onKicked(detail);
}

function onKicked(detail: string) {
  if (!line && state.login.status !== "ok") return;
  console.error("這台裝置的登入被取消了：", detail);
  line?.close(); // 停掉舊連線：不然它會一直重試、一直報「已登出」，干擾下一次登入
  line = undefined;
  state.login = {
    status: "idle",
    error: "這台的登入已被取消（可能在別台機器登入了 enil，或在手機上把這個裝置登出了）。" +
      "要在這台用就重新登入 —— 會把另一台踢掉。",
  };
  writeState();
}

/** 推送救不回來：結束 process，讓 systemd（Restart=on-failure）重開、用快取憑證重新登入。 */
function restart(reason: string) {
  console.error(`推送失效（${reason}），5 秒後重啟 daemon`);
  setTimeout(() => { flushOpStats(); process.exit(1); }, 5_000);
}

// 送過 subscribe 的連線。之後每則新訊息都會收到一行 { event: "message", data: Msg }。
const subscribers = new Set<Socket>();
// 送過 archive＋follow 的連線，與它要的聊天室（沒指定就全部）。存檔每多一行就收到一行
// { event: "archive", data: 那一行 }。跟 subscribers 分開：這裡含 OpenChat，舊的訂閱者不該突然收到。
const followers = new Map<Socket, string | undefined>();

// ------------------------------------------------------------------ 啟動

mkdirSync(STATE_DIR, { recursive: true });
const [SOCK, ...ALSO] = sockPaths(STATE_DIR); // 要在目錄建好之後算，ALSO 只有 Windows 的預設目錄才有
// 上一次還沒讀的 VIP 提醒：只放在記憶體的話，daemon 一重開就沒了，而那則訊息已經存檔過，
// 補抓時也不會再當成新的 —— 提醒就這樣被吞掉。從上次存的讀回來。
function restoreVip() {
  const old = vipLoaded ? undefined : loadVip();
  if (!old) return;
  vipLoaded = true;
  state.vip = [...old, ...state.vip].slice(-VIP_ALERTS_MAX);
  // 重啟不算「提醒有變」：這些上次就通報過了，不要每次重啟都再響一輪。
  activitySig = [...old.map((a) => a.id), ...(activitySig ? [activitySig] : [])].join(",");
}
function restore() {
  restoreVip();
  backlog = new Backlog(CATCHUP_FILE);
  state.missing = backlog.missing;
  restored = true;
}
// 手機 app 的入口：同一套協定走 TCP。只聽 127.0.0.1，對 tailnet 開放交給 `tailscale serve --tcp`，
// 這樣 daemon 不必知道 Tailscale 的位址，也不會因為 tailscaled 還沒起來就綁不上。
// unix socket 靠檔案權限擋人；TCP 沒有那層，所以第一筆必須是 { cmd: "auth", token }。
const REMOTE_PORT = Number(process.env.ENIL_REMOTE_PORT) || 5463;
const REMOTE_TOKEN = existsSync(REMOTE_TOKEN_FILE) ? readFileSync(REMOTE_TOKEN_FILE, "utf8").trim() : "";
const sha = (s: string) => createHash("sha256").update(s).digest();
// 先雜湊再比：timingSafeEqual 要兩邊等長，而且長度本身也不該漏出去。
const tokenOk = (t: unknown) => typeof t === "string" && timingSafeEqual(sha(t), sha(REMOTE_TOKEN));

const NO_SESSION = new Set(["state", "login", "unlock", "lock", "export-key", "export-key-confirm", "file", "push-register", "vip", "search", "archive", "imports", "importRemove", "importRestore", "importDelete", "importedChats", "importUploadStart", "importUploadChunk", "importUploadCancel", "exportTxt", "exportBackup", "exportChunk", "exportCancel", "importBackup"]);

/** 回應裡有匯入訊息的指令。 */
const WITH_IMPORTS = new Set(["history", "squareRead", "search", "exportTxt"]);

/** 已經上鎖、正要結束：手上沒有鑰匙了，記憶體裡的狀態也不能再給出去。 */
let closing = false;

const onConn = (remote: boolean) => (sock: Socket) => {
  let authed = !remote;
  let buf = "";
  sock.setEncoding("utf8"); // 一個字可能被切在兩段之間，要等湊齊再變成文字
  sock.on("data", async (chunk) => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const raw = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!raw.trim()) continue;
      let reply: string;
      let exitAfter = false;
      let reqId: unknown;
      try {
        const req = JSON.parse(raw);
        reqId = req.id;
        if (!authed) {
          if (req.cmd !== "auth" || !tokenOk(req.token)) {
            sock.end(JSON.stringify({ ok: false, id: reqId, error: "未授權" }) + "\n");
            return;
          }
          authed = true;
          sock.write(JSON.stringify({ ok: true, id: reqId, data: { authed: true } }) + "\n");
          continue;
        }
        checkCommand(req.cmd, remote);
        if (closing) throw new Error("已經上鎖，daemon 正在結束");
        // subscribe 要的是這條連線本身，handlers 拿不到，所以在這層處理。
        // 登入前就能訂：訂閱者不必等 daemon 登入完再重連。
        if (req.cmd === "subscribe") {
          subscribers.add(sock);
          sock.write(JSON.stringify({ ok: true, id: reqId, data: { subscribed: true } }) + "\n");
          continue;
        }
        // 同樣要的是連線本身。先給 since 之後已經有的（沒給就只要新的），同一輪就登記，中間不會漏。
        if (req.cmd === "archive" && req.follow) {
          requireVault();
          const lines = req.since === undefined ? [] : archiveFrom(readArchive(), req.chat, req.since);
          const unreadable = req.since === undefined ? undefined : unreadableLines() || undefined;
          followers.set(sock, req.chat);
          sock.write(JSON.stringify({ ok: true, id: reqId, data: { lines, unreadable } }) + "\n");
          continue;
        }
        const handler = handlers[req.cmd];
        if (!handler) throw new Error(`不認得的指令：${req.cmd}`);
        if (req.cmd.startsWith("send") && isImportedChat(req.chat)) throw new Error("這是匯入的聊天室，不能傳訊息");
        // state 在登入前就能查（UI 靠它顯示 QR）；file、push-register、vip、search、archive、大部分 import 不碰 LINE；其餘指令要有 session。
        if (!NO_SESSION.has(req.cmd) && !line) {
          requireVault();
          throw new Error("還沒登入");
        }
        // id 原樣回傳：呼叫端同時發多筆時才不會把回應對錯請求。
        const data = await handler(line!, req);
        // 有一批匯入的讀不了：照樣給其他的，但要講少了哪一批。
        const missing = WITH_IMPORTS.has(req.cmd) || (req.cmd === "archive" && req.imported) ? missingImports(req.chat) : [];
        reply = JSON.stringify({ ok: true, id: reqId, data, ...(missing.length && { missingImports: missing }) });
        exitAfter = req.cmd === "lock";
      } catch (err) {
        const code = err instanceof VaultError ? `vault-${err.code}` : undefined;
        reply = JSON.stringify({ ok: false, id: reqId, error: (err as Error)?.message ?? String(err), code });
      }
      // lock 的回應寫完才結束
      sock.write(reply + "\n", exitAfter ? () => stop(1) : undefined);
    }
  });
  sock.on("error", () => { /* client 斷線不是 daemon 的問題 */ });
  sock.on("close", () => { subscribers.delete(sock); followers.delete(sock); });
};
// 只有一個 daemon 能跑，開關加密的指令也占著同一個位置。占到之後才讀設定、憑證與提醒：在那之前讀的可能被指令換掉了。
// 先占資料夾自己的那條（指令占的是它），Windows 的預設資料夾再多聽一條給用戶端。
const server = createServer(onConn(false));
try {
  for (const sock of [...ALSO, SOCK]) await listenAlone(sock === SOCK ? server : createServer(onConn(false)), sock);
} catch (err) {
  if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err;
  console.error("已經有一個 daemon 在跑了，或另一個視窗正在執行加密的指令。");
  process.exit(1);
}
console.log(`👂 ${SOCK}`);
if (REMOTE_TOKEN) {
  // 開不起來（埠被占）不該拖垮 daemon：本機的消費者照常能用。
  createServer(onConn(true))
    .on("error", (e) => console.warn("手機入口開不起來：", e.message))
    .listen(REMOTE_PORT, "127.0.0.1", () => console.log(`📱 127.0.0.1:${REMOTE_PORT}`));
}


/** 拿鑰匙最多擋住啟動多久。系統保管處可能正在等人按同意。 */
const VAULT_WAIT_MS = 5_000;
opening = openVault(); // 沒開加密就馬上好
await Promise.race([opening, new Promise((resolve) => setTimeout(resolve, VAULT_WAIT_MS))]);
/** 還在等鑰匙就說明原因，不然 state 看起來像正在登入。 */
const showLocked = () => { state.login = { status: "idle", error: vaultState().error }; };
if (vaultState().error) showLocked();
else restore();
clearQr();
cleanBatches();
writeState();

// 心跳。state.json 的 updatedAt 是消費者判斷「daemon 還活著」的唯一依據
// （omarchy 面板超過三分鐘就顯示 DAEMON OFFLINE）。原本只有登入成功後的 resync
// 會定期寫，於是卡在 idle 等人登入時反而看起來像死了 —— 面板因此把登入鈕藏起來，
// 就再也登不進去。心跳要跟登入狀態無關。
setInterval(writeState, RESYNC_MS);

/**
 * 登入分兩種，只有一種可以自動做：
 *   - 快取 token 續期：不需要人，靜默完成 → 啟動時自動試
 *   - QR 登入：需要有人拿手機在旁邊 → 只在收到 login 指令時才做
 *
 * 混在一起的後果實測過：憑證失效後 daemon 整夜每五分鐘產一張沒人掃的 QR。
 */
let loggingIn = false;
/** 正在拿聊天室清單或對帳的連線。同一個連線一次只跑一輪；登入那次也算。 */
let resyncing: Line | undefined;

/**
 * 開機時網路常常比 daemon 晚到：refresh 只試一次的話，就停在 idle 等人手動重啟。
 * 只重試「可能是網路」的失敗（NeedsQrLogin.retryable），被伺服器拒絕的不試 —— 那要人掃 QR。
 * 重試只走快取 token 續期，不會產 QR（見上面「需不需要人在場」）。
 */
const RETRY_MIN_MS = 10_000;
const RETRY_MAX_MS = 5 * 60_000;
let retryDelay = RETRY_MIN_MS;
let retryTimer: NodeJS.Timeout | undefined;

async function startLogin(force: boolean): Promise<void> {
  if (loggingIn || line) return;
  loggingIn = true;
  state.login = { status: "starting" };
  writeState();
  try {
    const client = await Line.connect({
      onQr: async (url) => {
        clearQr();                       // 舊的 QR 已失效，別留著
        const path = await writeQrPng(url);
        // 產不出 PNG 也還是能登入 —— url 本身就是 QR 的內容，UI 可以自己畫。
        // 把原因一起寫進 state，面板才不用猜「為什麼沒有圖」。
        state.login = path
          ? { status: "qr", qrPng: path, url }
          : { status: "qr", url, error: QRENCODE_HINT };
        writeState();
        // 有終端機就也印出來。headless 時只有 state.json 那條路，
        // 但從終端機起 daemon 的人不該還要自己去開 PNG。
        if (process.stdout.isTTY) {
          console.log("\n用手機 LINE 掃下面的 QR：\n" + url + "\n");
          qrcode.generate(url, { small: true });
        } else if (path) {
          console.log(`QR 已寫入 ${path}（enil 的登入畫面會顯示它）`);
        } else {
          console.log(`沒有 PNG，用這個網址登入：\n${url}`);
        }
      },
      onPin: (pin) => {
        state.login = { status: "pin", pin };
        writeState();
        console.log(`\n>>> 到手機 LINE 輸入這組 PIN：  ${pin}\n`);
      },
    }, { qrAllowed: force });
    // 連上了就是登入了：先標 ok、掛好監聽，再去拿聊天室清單。清單拿不到（例如剛好斷網）只是
    // 少一份清單，每分鐘的 resync 會補 —— 以前清單那步一丟例外就整個掉進 catch：state 寫成 idle，
    // line 卻留著，之後每次按登入都被開頭的 `if (line) return` 吞掉，TUI 永遠等不到 QR；
    // 推送的監聽也沒掛上，新訊息只能靠對帳補抓（實際發生過）。
    line = client;
    clearTimeout(retryTimer);
    retryDelay = RETRY_MIN_MS;
    clearQr();
    state.me = line.me;
    state.login = { status: "ok" };
    lastPushAt = Date.now();
    // 要在開始收推送之前：新訊息一進來，known 就看不出缺口了
    backlog.begin(known, seen);
    line.onMessage((m) => onIncoming(m));
    line.onEvents(onChatEvent);
    line.onAnyOp(tallyOp);
    line.onAnyOp(onCallOp);
    const session = line;
    line.onTrouble((kind, detail) => {
      if (session !== line) return; // 已經被換掉的連線
      if (kind === "push-dead") restart(detail);
      else void onKickSignal(detail, session);
    });
    resyncing = session;
    try {
      mergeChats(await line.chats(50));
      noteOffline(session.latest());
    } catch (err) {
      console.warn("登入了，但聊天室清單還拿不到（下次 resync 再補）：", (err as Error)?.message ?? err);
    } finally {
      if (resyncing === session) resyncing = undefined;
    }
    writeState();
    console.log(`✅ ${line.me.displayName}｜${state.chats.length} 個聊天室`);
    void fillPreviews();
  } catch (err) {
    // 走到這裡就是沒登入成功：line 不能留著，不然下一次登入會被開頭的檢查擋掉
    line = undefined;
    clearQr();
    const message = (err as Error)?.message ?? String(err);
    if (!force) {
      // 快取憑證不能用（沒有、被拒、或網路問題）。不自作主張開 QR —— 等人按登入。
      // 原因要寫進 state：TUI 的登入畫面會顯示，人才知道是被別台踢了還是網路斷了。
      const reason = err instanceof NeedsQrLogin ? err.reason : err instanceof VaultError ? message : undefined;
      state.login = reason ? { status: "idle", error: reason } : { status: "idle" };
      console.log(reason ?? "沒有可用的憑證。開 enil 登入，或跑 cli.ts login。");
      if (err instanceof NeedsQrLogin && err.retryable) {
        console.log(`${Math.round(retryDelay / 1000)} 秒後再試一次`);
        clearTimeout(retryTimer);
        retryTimer = setTimeout(() => void startLogin(false), retryDelay);
        retryDelay = Math.min(retryDelay * 2, RETRY_MAX_MS);
      }
    } else {
      console.warn("登入失敗：", message);
      state.login = { status: "error", error: err instanceof VaultError ? message : message + "（再按一次登入可重試）" };
    }
    writeState();
  } finally {
    loggingIn = false;
  }
}

// 定期工作。只建一次，跟登入幾次無關（被踢之後重新登入不會疊出第二組）；沒登入時跳過。
//
// OpenChat 只存檔與推 square-message，不進 state.chats —— chats() 看不到 square，下一次 resync 就會把它們
// 洗掉，結果是聊天室清單每分鐘閃一次。要顯示得先讓 chats 認識 square，那是另一件事。
setInterval(async () => {
  if (!line) return;
  try {
    await line.squareMessages((m) => {
      archive(m);
      push("square-message", m);
    }, archive, (chat) => push("square-ready", { chat }));
  } catch (err) {
    console.warn("OpenChat 拉取失敗：", (err as Error)?.message ?? err);
  }
}, SQUARE_MS);
setInterval(async () => {
  // 上一輪還沒跑完就跳過：清單很慢時，晚回來的舊清單會蓋掉新的未讀
  if (!line || resyncing === line) return;
  const session = resyncing = line;
  try {
    const chats = await session.chats(50);
    if (line !== session) return; // 等的時候被登出或換了連線
    mergeChats(chats);
    writeState();
    await catchUp(session);
  } catch (err) {
    console.warn("resync 失敗：", (err as Error)?.message ?? err);
  } finally {
    if (resyncing === session) resyncing = undefined;
  }
}, RESYNC_MS);

/**
 * 沒有鑰匙就讀不到憑證與存檔：不登入、不產生 QR、不寫檔，隔一陣子再試（systemd、系統保管處可能比 daemon 晚準備好）。
 * 有了才讀回上次的資料。啟動只試快取憑證；沒有就停在 idle 等人按登入。
 */
async function begin() {
  let said: string | undefined;
  for (let delay = RETRY_MIN_MS; vaultState().error; delay = Math.min(delay * 2, RETRY_MAX_MS)) {
    if (!await opening) break;
    const { error } = vaultState();
    if (error !== said) console.warn(`🔒 ${error}（會自動再試）`); // 同樣的原因只講一次，等一整夜也不洗版
    said = error;
    showLocked();
    writeState();
    await new Promise<void>((resolve) => { wake = resolve; setTimeout(resolve, delay); });
    opening = openVault();
  }
  if (!restored) restore();
  await finishMigration();
  seedKnownFromArchive();
  migrated = true;
  doneMigrating();
  await startLogin(wantLogin);
}
void begin();

// linejs 背景的 noop（連線檢查）失敗時沒有 .catch —— 被踢的那一刻，NOT_AUTHORIZED_DEVICE 會從
// 這裡冒出來，以前整個 daemon 就當掉、重開後只說「沒有可用的憑證」。那種當成被踢處理；
// 其他沒被接住的錯誤照舊結束 process（Node 的預設行為），讓 systemd 重開。
process.on("unhandledRejection", (err) => {
  const data = (err as any)?.data;
  if (data?.code === "NOT_AUTHORIZED_DEVICE") return void onKickSignal(String(data.reason ?? data.code));
  console.error("未處理的錯誤：", err);
  flushOpStats();
  process.exit(1);
});

function stop(code: number) {
  flushOpStats(); // systemd 重啟時別把最後十分鐘的統計丟掉
  server.close();
  clearQr();
  try { unlinkSync(SOCK); } catch { /* 已經沒了 */ }
  process.exit(code);
}
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => stop(0));
