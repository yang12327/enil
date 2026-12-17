// 讀官方 LINE「傳送聊天記錄」匯出的 txt。純函式：不碰檔案系統，也不碰 LINE。
//
// LINE 沒有公開格式文件，寫法隨平台、語言、版本而變。所以原則是**不猜**：
// 有歧義就用 needs 交回去問人，看不懂的行放進 unknown（行號與原文），不會默默丟掉。

export type LineTxtKind =
  | "text" | "photo" | "video" | "sticker" | "voice" | "file" | "album" | "note" | "location"
  | "call" | "unsent" | "system";

export interface LineTxtMessage {
  /** 在檔案裡的第幾行到第幾行，從 1 起算。 */
  line: number;
  endLine: number;
  /** YYYY-MM-DD。檔案沒寫時區，這裡也不換算。 */
  date: string;
  /** HH:MM，24 小時制。txt 只精確到分鐘。 */
  time: string;
  /** 系統訊息沒有發話者，是 null。 */
  name: string | null;
  /** 原文。多行以 \n 相接，外層包的雙引號已去掉。 */
  text: string;
  /** 只供顯示用：真的有人打「[照片]」也會是 photo，所以原文一定要留著。 */
  kind: LineTxtKind;
}

export interface LineTxtOptions {
  /** 已知的發話者名字。空格分隔的版本靠它切開名字與內容。 */
  names?: string[];
  /** 「Sun, 01/25/2026」這種寫法的月日順序。沒給就從內容判斷。 */
  dateOrder?: "mdy" | "dmy";
}

/** 要先問人才能往下讀。 */
export type LineTxtNeeds =
  | { type: "names"; candidates: NameCandidate[] }
  | { type: "date-order" };

export interface NameCandidate { name: string; count: number }

export interface LineTxtResult {
  format: "tab" | "space";
  /** 檔頭。direct 是 null 表示看不出是一對一還是群組。 */
  header?: { line: number; chatName: string; direct: boolean | null };
  /** 儲存時間的原文。 */
  savedAt?: string;
  /** 有值時 messages 一定是空的 —— 問清楚、帶著答案再讀一次。 */
  needs?: LineTxtNeeds;
  /** 認得出來但還不支援的語言。同樣不會有 messages。 */
  unsupported?: "th";
  messages: LineTxtMessage[];
  days: { line: number; date: string }[];
  unknown: { line: number; text: string }[];
  /** 空格分隔的版本裡，對不上 names 的行最可能是誰說的。那些行同時在 unknown 裡。 */
  nameCandidates: NameCandidate[];
  /**
   * date-backwards：日期往回跳，可能是內文剛好長得像日期行。
   * date-like：整行像日期，但沒當成日期行（星期不符、前面沒空行，或後面接的不是訊息）。
   * undecodable：有位元組解不開，原文已經缺字。
   */
  warnings: { type: "date-backwards" | "date-like" | "undecodable"; line: number }[];
}

// ---- 編碼 ----

/** 位元組可以分段給；先接起來才解碼，所以怎麼分段都不會切壞字。 */
export function decodeLineTxt(input: Uint8Array | Uint8Array[]): { text: string; lossy: boolean } {
  const bytes = Array.isArray(input) ? Buffer.concat(input) : input;
  // 沒有 BOM 的 UTF-16：第一個字是「[」或數字，高位元組必定是 0。正常的 UTF-8 文字不會有 0。
  const enc =
    (bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] !== 0 && bytes[1] === 0) ? "utf-16le"
    : (bytes[0] === 0xfe && bytes[1] === 0xff) || (bytes[0] === 0 && bytes[1] !== 0) ? "utf-16be"
    : "utf-8";
  try {
    return { text: new TextDecoder(enc, { fatal: true }).decode(bytes), lossy: false };
  } catch {
    return { text: new TextDecoder(enc).decode(bytes), lossy: true };
  }
}

// ---- 一行一行的判斷 ----

/** 時間與日期裡會夾看不見的字（細空格、方向標記）。只用在判斷結構，不拿來改名字與內容。 */
const norm = (s: string) => s.replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, "").replace(/\s/g, " ").trim();

const TIME = /^(?:(上午|下午|午前|午後|AM|PM)\s?)?(\d{1,2}):(\d{2})(?:\s?(AM|PM))?(?=\s|$)/i;

/** 回 null 表示長得像時間但不合理（例如 25:99）。 */
function toTime(m: RegExpMatchArray): string | null {
  let h = Number(m[2]);
  const half = (m[1] ?? m[4])?.toUpperCase();
  if (half) {
    const pm = half === "PM" || half === "下午" || half === "午後";
    if (pm && h < 12) h += 12;
    else if (!pm && h === 12) h = 0;
  }
  if (h === 24) h = 0; // 有的版本把午夜那一小時寫成 24:53，仍算在同一個日期底下
  return h < 24 && Number(m[3]) < 60 ? `${String(h).padStart(2, "0")}:${m[3]}` : null;
}

interface Start { time: string | null; rest: string }

/** 這行是不是一則訊息的開頭。rest 是時間之後的原文。 */
function startOf(line: string, format: "tab" | "space"): Start | null {
  if (format === "tab") {
    const tab = line.indexOf("\t");
    if (tab < 1 || tab > 24) return null;
    const head = norm(line.slice(0, tab));
    const m = head.match(TIME);
    return m && m[0] === head ? { time: toTime(m), rest: line.slice(tab + 1) } : null;
  }
  const m = line.match(TIME);
  return m && line.length > m[0].length ? { time: toTime(m), rest: line.slice(m[0].length + 1) } : null;
}

const WEEKDAYS: Record<string, number> = {
  日: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 月: 1, 火: 2, 水: 3, 木: 4, 金: 5, 土: 6,
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
};
const WD = "(?:週|周|星期|禮拜)?[日一二三四五六]|[日月火水木金土](?:曜日?)?|(?:sun|mon|tue|wed|thu|fri|sat)[a-z]*\\.?";
const YMD_PAREN = new RegExp(`^(\\d{4})([/.])(\\d{1,2})\\2(\\d{1,2}) ?[(（](${WD})[)）]$`, "i");
const YMD_SPACE = new RegExp(`^(\\d{4})(\\.)(\\d{1,2})\\2(\\d{1,2}) (${WD})$`, "i");
const XXY = new RegExp(`^(${WD}),? (\\d{1,2})/(\\d{1,2})/(\\d{4})$`, "i");

function weekdayOf(s: string): number {
  return WEEKDAYS[s.slice(0, 3).toLowerCase()] ?? WEEKDAYS[s.replace(/^(週|周|星期|禮拜)|曜日?$/g, "")];
}

/** 日期要存在，而且星期要對得上 —— 這能擋掉多數「內文剛好像日期」的行。 */
function toDate(y: number, mo: number, d: number, wd: string): string | null {
  const t = new Date(Date.UTC(y, mo - 1, d));
  if (y < 2011 || y > 2100 || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d || t.getUTCDay() !== weekdayOf(wd)) return null;
  return t.toISOString().slice(0, 10);
}

/** undefined：不像日期行。null：像，但日期不存在或星期不符。 */
function dateOf(line: string, format: "tab" | "space", order: "mdy" | "dmy"): string | null | undefined {
  if (line.length > 40) return undefined;
  const s = norm(line);
  const a = s.match(YMD_PAREN) ?? (format === "space" ? s.match(YMD_SPACE) : null);
  if (a) return toDate(+a[1], +a[3], +a[4], a[5]);
  const b = s.match(XXY);
  if (b) return order === "mdy" ? toDate(+b[4], +b[2], +b[3], b[1]) : toDate(+b[4], +b[3], +b[2], b[1]);
  return undefined;
}

const HEADERS: [RegExp, boolean | null][] = [
  [/^[與与]\s?(.+?)\s?的聊天[記紀记]錄?录?$/, true],
  [/^(.+?)\s?的聊天[記紀记]錄?录?$/, false],
  [/^Chat history with (.+)$/i, null], // 英文版一對一和群組都看過這種寫法
  [/^(.+)とのトーク履歴$/, true],
  [/^(.+)のトーク履歴$/, false],
];
const SAVED = /^(?:儲存日期|储存日期|保存日期|Saved on|保存日時)\s*[:：]\s*(.+)$/i;

function headerOf(line: string): { chatName: string; direct: boolean | null } | null {
  const s = line.replace(/^[\u200e\u200f\ufeff]*(?:\[LINE\]\s*)?/, "").trimEnd();
  for (const [re, direct] of HEADERS) {
    const m = s.match(re);
    if (m) return { chatName: m[1], direct };
  }
  return null;
}

// ---- 內容分類 ----

const BRACKETED: [RegExp, LineTxtKind][] = [
  [/^\[(照片|圖片|Photos?|写真|画像)\]$/i, "photo"],
  [/^\[(影片|Videos?|動画)\]$/i, "video"],
  [/^\[(貼圖|Stickers?|スタンプ)\]$/i, "sticker"],
  [/^\[(語音訊息|Voice messages?|ボイスメッセージ)\]$/i, "voice"],
  [/^\[(檔案|Files?|ファイル)\]/i, "file"],
  [/^\[(相簿|Albums?|アルバム)\]/i, "album"],
  [/^\[(記事本|Notes?|ノート)\]/i, "note"],
  [/^\[(位置|位置訊息|位置資訊|Location|位置情報)\]/i, "location"],
];
// 空格分隔的版本，佔位文字沒有括號。
const BARE: [RegExp, LineTxtKind][] = [
  [/^(照片|圖片|Photos?|写真|画像)$/i, "photo"],
  [/^(影片|Videos?|動画)$/i, "video"],
  [/^(貼圖|Stickers?|スタンプ)$/i, "sticker"],
  [/^(語音訊息|Voice messages?|ボイスメッセージ)$/i, "voice"],
];
const CALL = /^☎|^(通話時間|Call time)\s*\d+(:\d{2}){1,2}$|^(未接來電|無人接聽|您已取消通話|Missed call|No answer|Canceled call|不在着信|応答なし)$/i;
const UNSENT = /(已收回訊息|unsent a message|メッセージの送信を取り消しました)[。.]?$/i;
const UNSENT_BY_SENDER = /^(您|你|You\s)?(已收回訊息|unsent a message|メッセージの送信を取り消しました)[。.]?$/i;
// 空格分隔的版本沒有欄位可看，只能靠字樣認出系統訊息。
const SYSTEM = /(加入(了)?(群組|聊天)|離開(了)?(群組|聊天)|joined the (group|chat)|left the (group|chat)|(グループ|トーク)に参加しました|(グループ|トーク)を退会しました)[。.]?$/i;

function kindOf(text: string, name: string | null, format: "tab" | "space"): LineTxtKind {
  if (CALL.test(text)) return "call";
  if ((name === null ? UNSENT : UNSENT_BY_SENDER).test(text)) return "unsent";
  if (name === null) return "system";
  for (const [re, kind] of format === "space" ? [...BRACKETED, ...BARE] : BRACKETED) if (re.test(text)) return kind;
  return "text";
}

// ---- 空格分隔版的名字 ----

/** 統計每行開頭重複出現的字，交給人確認。同樣次數時留最長的：「John」與「John Smith」一樣多，就是後者。 */
function guessNames(rests: string[]): NameCandidate[] {
  const prefixes = (rest: string) => {
    const words = rest.split(" ");
    return words.slice(0, Math.min(words.length - 1, 5)).map((_, i) => words.slice(0, i + 1).join(" ")).filter(Boolean);
  };
  const count = new Map<string, number>();
  for (const r of rests) for (const p of prefixes(r)) count.set(p, (count.get(p) ?? 0) + 1);
  const picked = new Map<string, number>();
  for (const r of rests) {
    const ps = prefixes(r);
    if (!ps.length) continue;
    const top = count.get(ps[0])!;
    // 只出現一次的人也要列出來，但那時無從判斷名字多長，給第一個字就好。
    const best = top === 1 ? ps[0] : ps.filter((p) => count.get(p) === top).at(-1)!;
    picked.set(best, top);
  }
  return [...picked].map(([name, n]) => ({ name, count: n })).sort((a, b) => b.count - a.count);
}

// ---- 主程式 ----

export function parseLineTxt(input: string | Uint8Array | Uint8Array[], opts: LineTxtOptions = {}): LineTxtResult {
  const { text, lossy } = typeof input === "string" ? { text: input, lossy: false } : decodeLineTxt(input);
  const lines = text.replace(/^\ufeff/, "").split(/\r?\n/);
  const blank = (i: number) => i < 0 || i >= lines.length || lines[i].trim() === "";

  const hasTab = lines.some((l) => startOf(l, "tab"));
  const format = !hasTab && lines.some((l) => l.length < 40 && YMD_SPACE.test(norm(l))) ? "space" : "tab";
  const result: LineTxtResult = { format, messages: [], days: [], unknown: [], nameCandidates: [], warnings: [] };
  if (lossy) lines.forEach((l, i) => l.includes("\ufffd") && result.warnings.push({ type: "undecodable", line: i + 1 }));

  const starts = lines.map((l) => startOf(l, format));

  // 泰文版是日在前、佛曆年份（2569 = 2026）。硬讀會差 543 年，所以整份不讀。
  if (lines.some((l, i) => l.length < 60 && blank(i - 1) && /(^|[ ,])\d{1,2}\/\d{1,2}\/25\d{2}($|[ (])/.test(norm(l)) && !starts[i])) {
    result.unsupported = "th";
    return result;
  }

  const order = opts.dateOrder ?? guessOrder(lines.filter((l, i) => blank(i - 1) && l.length < 40));
  if (!order) {
    result.needs = { type: "date-order" };
    return result;
  }

  // 名字長的先比，「小明」才不會搶走「小明 工作用」。
  const names = [...new Set(opts.names ?? [])].filter(Boolean).sort((a, b) => b.length - a.length);
  const split = (rest: string): { name: string | null; text: string } | null => {
    if (format === "tab") {
      const tab = rest.indexOf("\t");
      return tab < 0 ? { name: null, text: rest } : { name: rest.slice(0, tab) || null, text: rest.slice(tab + 1) };
    }
    const name = names.find((n) => rest.startsWith(n) && (rest.length === n.length || rest[n.length] === " "));
    if (name) return { name, text: rest.slice(name.length + 1) };
    return SYSTEM.test(rest) || UNSENT.test(rest) || CALL.test(rest) ? { name: null, text: rest } : null;
  };

  let date = "";
  let cur: { msg: LineTxtMessage; parts: string[] } | null = null;
  let pending: string[] = []; // 還不知道是內文的空行，還是訊息之間的空行
  let first = true;
  const orphans: string[] = []; // 空格分隔版裡對不上名字的行

  const close = () => {
    if (cur) {
      cur.msg.text = cur.parts.join("\n");
      cur.msg.kind = kindOf(cur.msg.text, cur.msg.name, format);
      result.messages.push(cur.msg);
    }
    cur = null;
    pending = [];
  };
  const unknown = (i: number) => result.unknown.push({ line: i + 1, text: lines[i] });

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (blank(i)) {
      pending.push(line);
      continue;
    }
    if (!date && !starts[i]) {
      const head = first ? headerOf(line) : null;
      first = false;
      if (head) {
        result.header = { line: i + 1, ...head };
        continue;
      }
      const saved = result.savedAt === undefined ? norm(line).match(SAVED) : null;
      if (saved) {
        result.savedAt = saved[1];
        continue;
      }
    }
    first = false;

    const d = dateOf(line, format, order);
    if (d !== undefined) {
      if (d && (!cur || (blank(i - 1) && nextIsStart(i)))) {
        close();
        if (date && d < date) result.warnings.push({ type: "date-backwards", line: i + 1 });
        date = d;
        result.days.push({ line: i + 1, date: d });
        continue;
      }
      result.warnings.push({ type: "date-like", line: i + 1 });
    }

    const start = starts[i];
    if (start) {
      close();
      const parts = split(start.rest);
      if (!parts) orphans.push(start.rest);
      if (!date || !start.time || !parts) {
        unknown(i);
        continue;
      }
      cur = {
        msg: { line: i + 1, endLine: i + 1, date, time: start.time, name: parts.name, text: "", kind: "text" },
        parts: [parts.text],
      };
      const end = quotedEnd(i, parts.text);
      if (end > i) {
        cur.parts = unquote([parts.text, ...lines.slice(i + 1, end + 1)].join("\n")).split("\n");
        cur.msg.endLine = end + 1;
        i = end;
      }
      continue;
    }

    if (cur) {
      cur.parts.push(...pending, line);
      cur.msg.endLine = i + 1;
      pending = [];
    } else unknown(i);
  }
  close();

  if (orphans.length) {
    result.nameCandidates = guessNames(orphans);
    // 一個名字都沒對上，代表根本還沒有能用的名單：先問，不要把整份當成看不懂。
    if (!result.messages.some((m) => m.name !== null)) {
      return { ...result, needs: { type: "names", candidates: result.nameCandidates }, messages: [], days: [], unknown: [] };
    }
  }

  // 「與」「と」也可能是群組名字的一部分（例：與神同行）。超過兩個人說話就一定是群組。
  if (result.header?.direct && new Set(result.messages.flatMap((m) => m.name ?? [])).size > 2) {
    const s = lines[result.header.line - 1];
    result.header.direct = false;
    result.header.chatName = (/^(?:\[LINE\]\s*)?([與与].+?)\s?的聊天/.exec(s) ?? /^(?:\[LINE\]\s*)?(.+と)のトーク履歴/.exec(s))?.[1] ?? result.header.chatName;
  }
  return result;

  /** 真的日期行後面一定接著訊息；內文裡的日期後面多半接著別的字。 */
  function nextIsStart(i: number): boolean {
    let j = i + 1;
    while (j < lines.length && blank(j)) j++;
    return !!starts[j];
  }

  /**
   * 用雙引號包起來的多行訊息到哪一行為止；不是這種就回 i。
   * 只找到下一則訊息之前：有人只打了半個引號時，不能把後面的訊息都吞進來。
   */
  function quotedEnd(i: number, text: string): number {
    let end = i;
    // 第一行的引號成對，代表是內文自己的引號（例：「"好" 是什麼意思」），不是外層包的。
    if (!text.startsWith('"') || (text.match(/"/g) ?? []).length % 2 === 0) return end;
    for (let j = i + 1; j < lines.length && !starts[j]; j++) if (lines[j].trimEnd().endsWith('"')) end = j;
    return end;
  }
}

function unquote(s: string): string {
  const inner = s.trimEnd().slice(1, -1);
  // 內文的引號有的版本會寫成兩個。全部成雙才還原，否則照原樣。
  return (inner.match(/"+/g) ?? []).every((q) => q.length % 2 === 0) ? inner.replaceAll('""', '"') : inner;
}

/** 月日順序：先看哪一種讀法的日期存在且星期相符，再看哪一種一路往後。分不出來就回 null。 */
function guessOrder(lines: string[]): "mdy" | "dmy" | null {
  const cands = lines.filter((l) => XXY.test(norm(l)));
  const read = (order: "mdy" | "dmy") => cands.map((l) => dateOf(l, "tab", order)).filter((d): d is string => !!d);
  const mdy = read("mdy");
  const dmy = read("dmy");
  if (mdy.length !== dmy.length) return mdy.length > dmy.length ? "mdy" : "dmy";
  if (mdy.join() === dmy.join()) return "mdy"; // 沒有這種日期，或月日相同，怎麼讀都一樣
  const back = (ds: string[]) => ds.filter((d, i) => i > 0 && d < ds[i - 1]).length;
  if (back(mdy) === back(dmy)) return null;
  return back(mdy) < back(dmy) ? "mdy" : "dmy";
}
