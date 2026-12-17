// 長時間離線後的補抓：記住每個聊天室缺哪一段，從新的往舊的一頁一頁翻，翻到上次收到的那則為止。
//
// 缺口要存檔。重開之後新訊息會先進存檔，光看存檔的最後一則，就看不出中間還缺一段了。
// 只記 mid、訊息編號與時間，沒有內容。判斷與翻頁都在這裡，碰 LINE 的動作由 daemon 給（見 Io）。
import { readFileSync, writeFileSync } from "node:fs";
import type { Anchor, Msg } from "./line.js";
import { replaceFile } from "./paths.js";
import { openText, seal } from "./vault.js";

/** 伺服器記的時間比訊息本身的時間晚一點點。交界處多看這麼多，已經有的由 id 擋掉。 */
const SLACK_MS = 5_000;
/** LINE 對次要裝置大約只留這麼久。 */
const RETENTION_MS = 14 * 24 * 3600_000;
/** 一次啟動最多翻幾頁。翻完還沒補齊就停到隔天，daemon 一直開著才不會永遠補不完。 */
export const MAX_PAGES = 300;
const PAGES_WINDOW_MS = 24 * 3600_000;
/** 最後一則在這段時間內的要先提醒（daemon 的 catchUp），才輪到靜靜補。更舊的已經不是「即時」的事。 */
const RING_WINDOW_MS = 24 * 3600_000;
/** 讀不到要連續這麼多次以後才可能放棄。照退避算，大約一個小時。 */
export const GIVE_UP_AFTER = 5;

/** 收到過的最後一則。start：沒真的收過，只是第一次看到這個聊天室時的起點；它和更早的都不補。 */
export interface Last { time: number; id: string; start?: boolean }

export interface Gap {
  chat: string;
  /** 上次收到的最後一則的時間：翻到這裡就接上了。 */
  after: number;
  /** after 是不是這個聊天室自己的紀錄。不是的話，只是「那時候 daemon 還活著」。 */
  known: boolean;
  /** 起點那則的編號（見 Last.start）。 */
  start?: string;
  /** 缺口這一頭的時間。 */
  to: number;
  /** 下一頁從哪裡往前翻。 */
  cursor: Anchor;
  /** 離線期間漏的。不是推送的錯，不能拿來判定推送死了。 */
  offline: boolean;
  /** 最近幾則已經提醒過了，剩下的靜靜補。 */
  rung?: boolean;
  /** 已經補到多舊。 */
  oldest?: number;
  fails?: number;
  retryAt?: number;
}

/** 伺服器已經沒有、補不回來的一段。 */
export interface Missing { chat: string; name: string; from: number; to: number }

/** 一頁（舊到新）裡屬於缺口的，與接上了沒。 */
export function within(gap: Gap, msgs: Msg[]): { fresh: Msg[]; reached: boolean } {
  const i = gap.start ? msgs.findIndex((m) => m.id === gap.start) : -1;
  if (i >= 0) return { fresh: msgs.slice(i + 1), reached: true };
  // 沒有自己的紀錄就沒有交界要多看，多看會撈到更早的
  const edge = gap.known ? gap.after - SLACK_MS : gap.after + 1;
  const fresh = msgs.filter((m) => m.time >= edge);
  return { fresh, reached: fresh.length < msgs.length };
}

const isTime = (t: unknown) => typeof t === "number" && t >= 0;

export interface Latest { mid: string; time: number; anchor: Anchor }

export interface Io {
  /** cursor 之前的一頁。沒有更舊的就不給 next。 */
  page(chat: string, cursor: Anchor): Promise<{ msgs: Msg[]; next?: Anchor }>;
  /** 存起來，已經有的略過。存不進去回 false，這頁下次重來。 */
  store(msgs: Msg[]): boolean;
  nameOf(chat: string): Promise<string>;
  /** 兩頁之間停一下，不要連發。 */
  pause(): Promise<unknown>;
}

export class Backlog {
  #file: string;
  gaps: Gap[] = [];
  missing: Missing[] = [];
  /** 各聊天室已經檢查到什麼時間。有些最後一則永遠進不了存檔（例如系統訊息），沒有它每次啟動都會重查。 */
  #checked: Record<string, number> = {};
  /** 開始收推送之前收到哪裡，記完缺口才清掉。存在檔案裡：中間斷電的話，新訊息已經進存檔，從存檔看不出缺口了。 */
  #offline?: Map<string, Last>;
  /** 那時收到過的編號。只在記憶體：沒有它頂多多查幾個聊天室。 */
  #had?: ReadonlySet<string>;
  #pages = 0;
  #since = 0;

  constructor(file: string) {
    this.#file = file;
    try {
      const saved = JSON.parse(openText("catchup", readFileSync(file, "utf8")));
      const { gaps, missing, checked, offline } = saved;
      if (!Array.isArray(gaps) || !gaps.every((g) => typeof g?.chat === "string" && isTime(g.after) && isTime(g.to) && g.cursor?.messageId)
        || !Array.isArray(missing)
        || !checked || typeof checked !== "object" || Array.isArray(checked) || !Object.values(checked).every(isTime)
        || offline !== undefined && !(Array.isArray(offline)
          && offline.every((o) => Array.isArray(o) && typeof o[0] === "string" && isTime(o[1]?.time) && typeof o[1].id === "string"))) throw new Error("格式不對");
      this.#offline = offline && new Map(offline);
      this.gaps = gaps;
      this.missing = missing;
      this.#checked = checked;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return; // 第一次跑
      console.error(`⚠️  離線補抓的進度讀不出來，之前還沒補完的部分可能不會再補（${file}）：`, (err as Error).message);
    }
  }

  #save() {
    try {
      writeFileSync(`${this.#file}.tmp`, seal("catchup", JSON.stringify({
        gaps: this.gaps, missing: this.missing, checked: this.#checked, offline: this.#offline && [...this.#offline],
      })), { mode: 0o600 });
      replaceFile(`${this.#file}.tmp`, this.#file);
    } catch (err) {
      console.warn("補抓進度沒存成：", (err as Error).message); // 記憶體裡的照樣繼續
    }
  }

  /** 開始收推送之前叫。上次還沒記完缺口就停掉的話，沿用上次的。 */
  begin(known: ReadonlyMap<string, Last>, seen: ReadonlySet<string>) {
    if (this.#offline || !known.size) return; // 完全沒有存檔就是第一次跑，不補
    this.#offline = new Map(known);
    this.#had = new Set(seen);
    this.#save();
  }

  /** 登入後第一次拿到聊天室清單時叫，把離線期間的缺口記下來。回傳新增幾個。 */
  noteOffline(latest: Latest[]): number {
    if (!this.#offline || !latest.length) return 0;
    const known = this.#offline;
    // 完全沒紀錄的聊天室（離線時才有人第一次傳來），從 daemon 最後還活著的時候算起
    let alive = 0;
    for (const { time } of known.values()) alive = Math.max(alive, time);
    const n = this.#add(latest, known, this.#had, alive);
    this.#offline = this.#had = undefined;
    this.#save();
    return n;
  }

  /** 拿伺服器上每個聊天室的最後一則，跟收到過的比，把缺口記下來。不發請求。沒紀錄過的聊天室不管。 */
  note(latest: Latest[], known: ReadonlyMap<string, Last>, seen: ReadonlySet<string>) {
    if (this.#add(latest, known, seen)) this.#save();
  }

  #add(latest: Latest[], known: ReadonlyMap<string, Last>, seen?: ReadonlySet<string>, alive?: number): number {
    let n = 0;
    for (const { mid, time, anchor } of latest) {
      const last = known.get(mid);
      const checked = this.#checked[mid] ?? 0;
      // 看編號，不只看時間：前後幾秒、甚至同一毫秒都可能有沒收到的
      if (time <= checked || last?.id === anchor.messageId || seen?.has(anchor.messageId)) continue;
      const own = Math.max(last?.time ?? 0, checked);
      if (own ? time < own : !alive || time <= alive) continue;
      this.gaps.push({
        chat: mid, after: own || alive!, known: own > 0, start: last?.start && last.time === own ? last.id : undefined,
        to: time, cursor: anchor, offline: alive !== undefined,
      });
      this.#checked[mid] = time;
      n++;
    }
    return n;
  }

  /** 還沒提醒過、最近才有動靜的缺口。before：最後一則比這更新的先不給，推送可能正要到。 */
  toRing(before: number): Gap[] {
    const now = Date.now();
    return this.gaps.filter((g) => this.#ringable(g, now) && g.to <= before && (g.retryAt ?? 0) <= now);
  }

  #ringable(g: Gap, now: number) { return !g.rung && now - g.to < RING_WINDOW_MS; }

  /** 最近幾則提醒過了。reached：那幾則就接上了，不用再翻。 */
  rung(gap: Gap, reached: boolean) {
    if (reached) return this.#done(gap);
    gap.rung = true;
    gap.fails = gap.retryAt = undefined;
    this.#save();
  }

  #done(gap: Gap) {
    this.gaps = this.gaps.filter((g) => g !== gap);
    this.#save();
  }

  /**
   * 這次沒讀到：晚點再試，間隔逐次拉長。試過幾次仍然不行才當成補不回來 ——
   * 空的（empty）是那時就放棄；出錯可能只是網路，要拖到伺服器也不會有了才放棄。
   */
  async fail(gap: Gap, empty: boolean, nameOf: Io["nameOf"]) {
    const now = Date.now();
    gap.fails = (gap.fails ?? 0) + 1;
    if (gap.fails > GIVE_UP_AFTER && (empty || now - gap.to > RETENTION_MS)) return this.#lose(gap, nameOf);
    gap.retryAt = now + Math.min(2 ** gap.fails, 360) * 60_000;
    this.#save();
  }

  /** 最多翻 max 頁。遇到錯誤就停，下一輪再來。 */
  async run(max: number, io: Io): Promise<void> {
    for (let n = 0; n < max; n++) {
      const now = Date.now();
      if (now - this.#since > PAGES_WINDOW_MS) { this.#since = now; this.#pages = 0; }
      const gap = this.gaps.find((g) => !this.#ringable(g, now) && (g.retryAt ?? 0) <= now);
      if (!gap || this.#pages >= MAX_PAGES) return;
      if (n) await io.pause();
      this.#pages++;
      if (this.#pages === MAX_PAGES) console.warn(`離線補抓已經翻了 ${MAX_PAGES} 頁，先停，明天再繼續`);
      let page;
      try {
        page = await io.page(gap.chat, gap.cursor);
      } catch (err) {
        console.warn("離線補抓失敗，晚點再試：", gap.chat.slice(0, 8), (err as Error)?.message ?? err);
        return this.fail(gap, false, io.nameOf);
      }
      if (!page.msgs.length) return this.fail(gap, true, io.nameOf);
      const { fresh, reached } = within(gap, page.msgs);
      if (!io.store(fresh)) return;
      for (const m of fresh) gap.oldest = Math.min(gap.oldest ?? m.time, m.time);
      if (reached) this.#done(gap); // 接上了
      else if (!page.next) {
        // 翻到底了。上次收到的那則就在這頁，或本來就沒有自己的紀錄（多半就是全部了），都不算缺；
        // 沒有紀錄又離線超過保留期的，才可能真的有缺。
        const whole = page.msgs.some((m) => m.time <= gap.after) || (!gap.known && now - gap.after < RETENTION_MS);
        if (whole) this.#done(gap);
        else await this.#lose(gap, io.nameOf);
      } else {
        gap.cursor = page.next;
        gap.fails = gap.retryAt = undefined;
        this.#save();
      }
      if (!this.gaps.length) console.log("離線期間的訊息補抓完了");
    }
  }

  /** 補不回來：記下從何時到何時。 */
  async #lose(gap: Gap, nameOf: Io["nameOf"]) {
    const m = { chat: gap.chat, name: await nameOf(gap.chat).catch(() => gap.chat), from: gap.after, to: gap.oldest ?? gap.to };
    this.missing.push(m);
    const at = (t: number) => new Date(t).toLocaleString("zh-TW", { hour12: false });
    console.warn(`⚠️  「${m.name}」從 ${at(m.from)} 到 ${at(m.to)} 之間的訊息補不回來：伺服器上已經沒有了（LINE 只留約兩週）`);
    this.#done(gap);
  }
}
