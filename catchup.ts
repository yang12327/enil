// 長時間離線後的補抓：記住每個聊天室缺哪一段，從新的往舊的一頁一頁翻，翻到上次收到的那則為止。
//
// 缺口要存檔。重開之後新訊息會先進存檔，光看存檔的最後一則，就看不出中間還缺一段了。
// 只記 mid、訊息編號與時間，沒有內容。判斷與翻頁都在這裡，碰 LINE 的動作由 daemon 給（見 Io）。
import { readFileSync, writeFileSync } from "node:fs";
import type { Anchor, Msg } from "./line.js";
import { replaceFile } from "./paths.js";

/** 伺服器記的時間比訊息本身的時間晚一點點，差這麼多以內不算缺。 */
export const SLACK_MS = 5_000;
/** LINE 對次要裝置大約只留這麼久。 */
const RETENTION_MS = 14 * 24 * 3600_000;
/** 一次啟動最多翻幾頁。翻完還沒補齊就停到隔天，daemon 一直開著才不會永遠補不完。 */
export const MAX_PAGES = 300;
const PAGES_WINDOW_MS = 24 * 3600_000;

export interface Gap {
  chat: string;
  /** 上次收到的最後一則的時間：翻到這裡就接上了。 */
  after: number;
  /** after 是不是這個聊天室自己的紀錄。不是的話，只是「那時候 daemon 還活著」。 */
  known: boolean;
  /** 缺口這一頭的時間。 */
  to: number;
  /** 下一頁從哪裡往前翻。 */
  cursor: Anchor;
  /** 已經補到多舊。 */
  oldest?: number;
  fails?: number;
  retryAt?: number;
}

/** 伺服器已經沒有、補不回來的一段。 */
export interface Missing { chat: string; name: string; from: number; to: number }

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
  #pages = 0;
  #since = 0;

  constructor(file: string) {
    this.#file = file;
    try {
      const saved = JSON.parse(readFileSync(file, "utf8"));
      this.gaps = saved.gaps ?? [];
      this.missing = saved.missing ?? [];
      this.#checked = saved.checked ?? {};
    } catch { /* 第一次跑，或檔案壞了：頂多重查一次 */ }
  }

  #save() {
    try {
      writeFileSync(`${this.#file}.tmp`, JSON.stringify({ gaps: this.gaps, missing: this.missing, checked: this.#checked }), { mode: 0o600 });
      replaceFile(`${this.#file}.tmp`, this.#file);
    } catch (err) {
      console.warn("補抓進度沒存成：", (err as Error).message); // 記憶體裡的照樣繼續
    }
  }

  /**
   * 拿伺服器上每個聊天室最後一則的時間，跟我們收到過的比，把缺口記下來。回傳新增幾個。不發請求。
   * alive：完全沒紀錄的聊天室用這個時間當起點；0 表示不管它們（第一次跑，不能把每個聊天室都抓一遍）。
   * minAge：只記最後一則比這更舊的。
   */
  note(latest: Latest[], known: ReadonlyMap<string, number>, alive: number, minAge = 0, now = Date.now()): number {
    const found = latest.flatMap(({ mid, time, anchor }): Gap[] => {
      const own = Math.max(known.get(mid) ?? 0, this.#checked[mid] ?? 0);
      const after = own || alive;
      if (!after || time <= after + SLACK_MS || now - time < minAge) return [];
      return [{ chat: mid, after, known: own > 0, to: time, cursor: anchor }];
    });
    if (!found.length) return 0;
    for (const g of found) this.#checked[g.chat] = g.to;
    this.gaps.push(...found);
    this.#save();
    return found.length;
  }

  /** 這個聊天室在 since 之後、還沒開始補的缺口。 */
  pending(chat: string, since: number): Gap | undefined {
    return this.gaps.find((g) => g.chat === chat && g.after >= since && g.oldest === undefined);
  }

  done(gap: Gap) {
    this.gaps = this.gaps.filter((g) => g !== gap);
    this.#save();
  }

  /** 最多翻 max 頁。遇到錯誤就停，下一輪再來。 */
  async run(max: number, io: Io): Promise<void> {
    for (let n = 0; n < max; n++) {
      const now = Date.now();
      if (now - this.#since > PAGES_WINDOW_MS) { this.#since = now; this.#pages = 0; }
      const gap = this.gaps.find((g) => (g.retryAt ?? 0) <= now);
      if (!gap || this.#pages >= MAX_PAGES) return;
      if (n) await io.pause();
      this.#pages++;
      if (this.#pages === MAX_PAGES) console.warn(`離線補抓已經翻了 ${MAX_PAGES} 頁，先停，明天再繼續`);
      let page;
      try {
        page = await io.page(gap.chat, gap.cursor);
      } catch (err) {
        console.warn("離線補抓失敗，晚點再試：", gap.chat.slice(0, 8), (err as Error)?.message ?? err);
        // 一直讀不到（例如退出的群組），拖到伺服器也不會有了才放棄。
        if (now - gap.to > RETENTION_MS) await this.#lose(gap, io);
        else {
          gap.fails = (gap.fails ?? 0) + 1;
          gap.retryAt = now + Math.min(2 ** gap.fails, 360) * 60_000;
          this.#save();
        }
        return;
      }
      const fresh = page.msgs.filter((m) => m.time > gap.after);
      if (!io.store(fresh)) return;
      for (const m of fresh) gap.oldest = Math.min(gap.oldest ?? m.time, m.time);
      if (fresh.length < page.msgs.length) this.done(gap); // 接上了
      else if (!page.next) await this.#lose(gap, io);
      else {
        gap.cursor = page.next;
        gap.fails = gap.retryAt = undefined;
        this.#save();
      }
      if (!this.gaps.length) console.log("離線期間的訊息補抓完了");
    }
  }

  /** 翻到底了還沒接上。 */
  async #lose(gap: Gap, io: Io) {
    // 沒有自己紀錄的聊天室，翻到底多半就是全部了；離線久到超過保留期才可能真的有缺。
    if (gap.known || Date.now() - gap.after > RETENTION_MS) {
      const m = { chat: gap.chat, name: await io.nameOf(gap.chat).catch(() => gap.chat), from: gap.after, to: gap.oldest ?? gap.to };
      this.missing.push(m);
      const at = (t: number) => new Date(t).toLocaleString("zh-TW", { hour12: false });
      console.warn(`⚠️  「${m.name}」從 ${at(m.from)} 到 ${at(m.to)} 之間的訊息補不回來：伺服器上已經沒有了（LINE 只留約兩週）`);
    }
    this.done(gap);
  }
}
