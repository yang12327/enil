// 長時間離線補抓的自我檢查：npx tsx catchup.test.ts
//
// 假的伺服器，不碰 LINE。守的是：補得齊、不重複、請求有上限、中途停掉接得下去、補不回來要講。

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const dir = mkdtempSync(join(tmpdir(), "enil-catchup-"));
process.env.ENIL_STATE_DIR = dir;

import assert from "node:assert";
import type { Anchor, Msg } from "./line.js";
const { Backlog, MAX_PAGES } = await import("./catchup.js");

const HOUR = 3600_000;
const now = Date.now();
const PAGE = 50;

/** 假伺服器：每個聊天室的訊息舊到新。page 跟真的一樣，會把錨點那則再給一次。 */
function world(chats: Record<string, number[]>) {
  const server = new Map(Object.entries(chats).map(([chat, times]) =>
    [chat, times.map((time, i) => ({ id: `${chat}-${i}`, chat, time, text: `${i}` }) as Msg)]));
  const saved: Msg[] = [];
  const w = {
    server, saved, requests: 0, down: false, full: false,
    latest: () => [...server].map(([mid, ms]) => ({ mid, time: ms.at(-1)!.time, anchor: at(ms.at(-1)!) })),
    io: {
      async page(chat: string, cursor: Anchor) {
        w.requests++;
        if (w.down) throw new Error("斷線");
        const ms = server.get(chat)!;
        const end = ms.findIndex((m) => m.id === cursor.messageId) + 1;
        const msgs = ms.slice(Math.max(0, end - PAGE), end);
        return { msgs, next: msgs.length && msgs[0].id !== cursor.messageId ? at(msgs[0]) : undefined };
      },
      store(msgs: Msg[]) {
        if (w.full) return false;
        for (const m of msgs) if (!saved.some((s) => s.id === m.id)) saved.push(m);
        return true;
      },
      nameOf: async (chat: string) => `名字${chat}`,
      pause: async () => {},
    },
  };
  return w;
}
const at = (m: Msg): Anchor => ({ messageId: m.id, deliveredTime: m.time });
/** 從 from 到 to 平均分布 n 則。 */
const spread = (from: number, to: number, n: number) => Array.from({ length: n }, (_, i) => Math.round(from + (to - from) * i / (n - 1)));
const ids = (ms: Msg[]) => [...ms].sort((a, b) => a.time - b.time).map((m) => m.id);
let files = 0;
const newFile = () => join(dir, `c${files++}.json`);

const warn = console.warn;
const warned: string[] = [];
console.warn = (...a: unknown[]) => void warned.push(a.join(" "));
console.log = ((log) => (...a: unknown[]) => a[0] === "離線期間的訊息補抓完了" ? undefined : log(...a))(console.log);

try {
  const last = now - 72 * HOUR; // 離線 3 天

  // 離線 3 天、200 則：全部補回，不重複，上次收到的那則不重抓。
  {
    const w = world({ c1: [last - HOUR, last, ...spread(last + HOUR, now - HOUR, 200)] });
    const b = new Backlog(newFile());
    assert.equal(b.note(w.latest(), new Map([["c1", last]]), last), 1);
    assert.equal(w.requests, 0, "記缺口不發請求");
    await b.run(10, w.io);
    assert.deepEqual(ids(w.saved), w.server.get("c1")!.slice(2).map((m) => m.id));
    assert.ok(w.requests <= 5, `${w.requests}`);
    assert.deepEqual([b.gaps, b.missing], [[], []]);
  }

  // 沒有缺口：一個請求都不發。第一次跑（沒有任何存檔）也是。
  {
    const w = world({ c1: [last], c2: [now - HOUR] });
    const b = new Backlog(newFile());
    assert.equal(b.note(w.latest(), new Map([["c1", last - 1000], ["c2", now - HOUR]]), now - HOUR), 0);
    assert.equal(b.note(w.latest(), new Map(), 0), 0);
    await b.run(10, w.io);
    assert.equal(w.requests, 0);
  }

  // 每輪都重開一次、每輪只准翻一頁：接著補，不從頭來。期間進來的新訊息不影響。
  {
    const w = world({ c1: [last, ...spread(last + HOUR, now - HOUR, 200)], c2: [last, ...spread(last + HOUR, now - HOUR, 120)] });
    const f = newFile();
    const known = new Map([["c1", last], ["c2", last]]);
    new Backlog(f).note(w.latest(), known, last);
    const want = [...w.server.values()].flatMap((ms) => ms.slice(1).map((m) => m.id)).sort();
    known.set("c1", now); // 重開後存檔的最後一則已經是新的，光看它看不出中間有缺
    known.set("c2", now);
    let rounds = 0;
    for (; new Backlog(f).gaps.length; rounds++) {
      const b = new Backlog(f);
      assert.equal(b.note(w.latest(), known, now), 0);
      const before = w.requests;
      await b.run(1, w.io);
      assert.equal(w.requests, before + 1);
      assert.ok(rounds < 20);
    }
    assert.deepEqual(w.saved.map((m) => m.id).sort(), want);
    assert.ok(rounds <= 9, `${rounds}`);
  }

  // 補到一半又離線一次：兩段都補得到。
  {
    const w = world({ c1: [last, ...spread(last + HOUR, last + 20 * HOUR, 120)] });
    const f = newFile();
    const b = new Backlog(f);
    b.note(w.latest(), new Map([["c1", last]]), last);
    await b.run(1, w.io);
    const second = world({ c1: [...w.server.get("c1")!.map((m) => m.time), ...spread(last + 40 * HOUR, now - HOUR, 80)] });
    second.saved.push(...w.saved);
    const b2 = new Backlog(f);
    b2.note(second.latest(), new Map([["c1", last + 20 * HOUR]]), last);
    assert.equal(b2.gaps.length, 2);
    await b2.run(20, second.io);
    assert.deepEqual(ids(second.saved), second.server.get("c1")!.slice(1).map((m) => m.id));
  }

  // 一直補不完也有上限：翻滿就停，缺口留著。
  {
    const w = world({ c1: [last, ...spread(last + HOUR, now - HOUR, MAX_PAGES * PAGE + 500)] });
    w.io.store = () => true; // 這裡只數請求
    const b = new Backlog(newFile());
    b.note(w.latest(), new Map([["c1", last]]), last);
    await b.run(MAX_PAGES * 2, w.io);
    assert.equal(w.requests, MAX_PAGES);
    assert.equal(b.gaps.length, 1);
  }

  // 伺服器只剩一部分：講清楚從哪裡缺到哪裡，重開還在，也不再重查。
  {
    const old = now - 20 * 24 * HOUR;
    const keep = now - 13 * 24 * HOUR;
    const w = world({ c1: spread(keep, now - HOUR, 60), c2: [now - 16 * 24 * HOUR] });
    const f = newFile();
    const known = new Map([["c1", old], ["c2", old]]);
    const b = new Backlog(f);
    b.note(w.latest(), known, old);
    w.server.set("c2", []); // 最後一則還看得到時間，內容已經沒了
    warned.length = 0;
    await b.run(20, w.io);
    assert.equal(w.saved.length, 60);
    const want = [{ chat: "c1", name: "名字c1", from: old, to: keep }, { chat: "c2", name: "名字c2", from: old, to: now - 16 * 24 * HOUR }];
    assert.deepEqual(b.missing, want);
    assert.equal(warned.filter((x) => x.includes("補不回來")).length, 2);
    const again = new Backlog(f);
    assert.deepEqual(again.missing, want);
    w.server.set("c2", [{ id: "c2-0", chat: "c2", time: now - 16 * 24 * HOUR } as Msg]);
    assert.equal(again.note(w.latest(), known, old), 0);
  }

  // 沒紀錄過的聊天室（離線時才有人第一次傳來）：補回來，翻到底不算缺。
  {
    const w = world({ new1: spread(last + HOUR, now - HOUR, 3), quiet: [last - HOUR] });
    const b = new Backlog(newFile());
    assert.equal(b.note(w.latest(), new Map([["c1", last]]), last), 1);
    await b.run(10, w.io);
    assert.equal(w.saved.length, 3);
    assert.deepEqual([b.gaps, b.missing], [[], []]);
  }

  // 斷線：停在原地，等一陣子再試，不連續敲。存不進去：這頁下次重來。
  {
    const w = world({ c1: [last, ...spread(last + HOUR, now - HOUR, 30)] });
    const f = newFile();
    const b = new Backlog(f);
    b.note(w.latest(), new Map([["c1", last]]), last);
    w.down = true;
    await b.run(10, w.io);
    await b.run(10, w.io);
    assert.equal(w.requests, 1);
    w.down = false;
    b.gaps[0].retryAt = 0;
    w.full = true;
    await b.run(10, w.io);
    assert.equal(b.gaps.length, 1);
    w.full = false;
    await b.run(10, w.io);
    assert.equal(w.saved.length, 30);
    assert.equal(b.gaps.length, 0);
  }

  // 進度檔壞掉不能讓 daemon 起不來。
  const broken = newFile();
  writeFileSync(broken, '{"gaps":[');
  assert.deepEqual(new Backlog(broken).gaps, []);
} finally {
  console.warn = warn;
  rmSync(dir, { recursive: true, force: true });
}

console.log("catchup ok");
