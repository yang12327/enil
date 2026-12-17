// 長時間離線補抓的自我檢查：npx tsx catchup.test.ts
//
// 假的伺服器，不碰 LINE。守的是：補得齊、不重複、請求有上限、中途停掉接得下去、補不回來要講。

import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const dir = mkdtempSync(join(tmpdir(), "enil-catchup-"));
process.env.ENIL_STATE_DIR = dir;

import assert from "node:assert";
import type { Last, Latest } from "./catchup.js";
import type { Anchor, Msg } from "./line.js";
const { Backlog, GIVE_UP_AFTER, MAX_PAGES } = await import("./catchup.js");
const { appendArchive, readArchive } = await import("./archive.js");
const { ARCHIVE_FILE } = await import("./paths.js");

const HOUR = 3600_000;
const now = Date.now();
const PAGE = 50;

/** 假伺服器：每個聊天室的訊息舊到新。page 跟真的一樣，會把錨點那則再給一次。存檔走真的寫檔，每個 world 從空的開始。 */
function world(chats: Record<string, number[]>) {
  const server = new Map(Object.entries(chats).map(([chat, times]) =>
    [chat, times.map((time, i) => ({ id: `${chat}-${i}`, chat, time, text: `${i}` }) as Msg)]));
  rmSync(ARCHIVE_FILE, { force: true });
  const seen = new Set<string>();
  const w = {
    server, seen, requests: 0, down: false, full: false,
    /** 存檔裡的 id，照寫進去的順序。 */
    saved: () => readArchive().map((l) => (JSON.parse(l) as Msg).id),
    /** 收到過的最後一則。 */
    known: (chat: string, i: number) => { const m = server.get(chat)![i]; seen.add(m.id); return [chat, { time: m.time, id: m.id }] as const; },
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
        for (const m of msgs) if (!seen.has(m.id)) { appendArchive(m); seen.add(m.id); }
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
const ids = (ms: Msg[]) => ms.map((m) => m.id);
/** 一頁一頁從新的往舊寫，頁裡是舊到新；每一頁的第一則會在下一頁再出現一次，不重寫。 */
const pagewise = (all: string[]) => {
  const out: string[] = [];
  for (let end = all.length, n = PAGE; end > 0; end -= n, n = PAGE - 1) out.push(...all.slice(Math.max(0, end - n), end));
  return out;
};
/** 一登入就拿到清單，記下離線期間的缺口。 */
function open(file: string, latest: Latest[], known: Map<string, Last>, seen = new Set<string>()) {
  const b = new Backlog(file);
  b.begin(known, seen);
  return Object.assign(b, { found: b.noteOffline(latest) });
}
/** 這裡只看靜靜補的那條路，所以最後一則都放在一天以前；要先提醒的見下面與 daemon.test.ts。 */
const DAY_AGO = now - 25 * HOUR;
let files = 0;
const newFile = () => join(dir, `c${files++}.json`);

const warn = console.warn;
const warned: string[] = [];
console.warn = (...a: unknown[]) => void warned.push(a.join(" "));
console.log = ((log) => (...a: unknown[]) => a[0] === "離線期間的訊息補抓完了" ? undefined : log(...a))(console.log);

try {
  const last = now - 96 * HOUR; // 離線好幾天

  // 200 則：全部補回，不重複，寫進存檔的順序也對。
  {
    const w = world({ c1: [last - HOUR, last, ...spread(last + HOUR, DAY_AGO, 200)] });
    const b = open(newFile(), w.latest(), new Map([w.known("c1", 1)]), w.seen);
    assert.equal(b.found, 1);
    assert.equal(w.requests, 0, "記缺口不發請求");
    await b.run(10, w.io);
    assert.deepEqual(w.saved(), pagewise(ids(w.server.get("c1")!.slice(2))));
    assert.ok(w.requests <= 5, `${w.requests}`);
    assert.deepEqual([b.gaps, b.missing], [[], []]);
  }

  // 沒有缺口：一個請求都不發。伺服器記的時間晚一點、最後一則不是時間最新的那則，都不算缺。第一次跑也不補。
  {
    const w = world({ c1: [last], c2: [last, last + 5], c3: [last] });
    const late = w.latest().map((l) => ({ ...l, time: l.time + 300 }));
    const known = new Map([w.known("c1", 0), w.known("c2", 0)]);
    w.seen.add("c2-1"); // 收到過，只是 known 記的是另一則
    assert.equal(open(newFile(), late.slice(0, 2), known, w.seen).found, 0);
    const b = new Backlog(newFile());
    b.note(late, known, w.seen); // c3 沒紀錄過，不管
    assert.equal(b.gaps.length, 0);
    const first = newFile();
    assert.equal(open(first, late, new Map()).found, 0);
    assert.equal(existsSync(first), false);
  }

  // 每輪都重開一次、每輪只准翻一頁：接著補，不從頭來。期間進來的新訊息不影響。
  {
    const w = world({ c1: [last, ...spread(last + HOUR, DAY_AGO, 200)], c2: [last, ...spread(last + HOUR, DAY_AGO, 120)] });
    const f = newFile();
    const want = [...w.server.values()].flatMap((ms) => ids(ms.slice(1))).sort();
    open(f, w.latest(), new Map([w.known("c1", 0), w.known("c2", 0)]), w.seen);
    const known = new Map([["c1", { time: now, id: "x" }], ["c2", { time: now, id: "y" }]]); // 存檔的最後一則已經是新的，光看它看不出中間有缺
    let rounds = 0;
    for (; new Backlog(f).gaps.length; rounds++) {
      const b = open(f, w.latest(), known, w.seen);
      assert.equal(b.found, 0);
      const before = w.requests;
      await b.run(1, w.io);
      assert.equal(w.requests, before + 1);
      assert.ok(rounds < 20);
    }
    assert.deepEqual(w.saved().sort(), want);
    assert.ok(rounds <= 10, `${rounds}`);
  }

  // 補到一半又離線一次：兩段都補得到。
  {
    const w = world({ c1: [last, ...spread(last + HOUR, last + 20 * HOUR, 120)] });
    const f = newFile();
    await open(f, w.latest(), new Map([w.known("c1", 0)]), w.seen).run(1, w.io);
    const ms = w.server.get("c1")!;
    const end = { time: ms.at(-1)!.time, id: ms.at(-1)!.id };
    spread(last + 40 * HOUR, DAY_AGO, 80).forEach((time, i) => ms.push({ ...ms[0], id: `c1-b${i}`, time }));
    const b = open(f, w.latest(), new Map([["c1", end]]), w.seen);
    assert.equal(b.gaps.length, 2);
    await b.run(20, w.io);
    assert.deepEqual(w.saved().sort(), ids(ms.slice(1)).sort());
  }

  // 一直補不完也有上限：翻滿就停，缺口留著。
  {
    const w = world({ c1: [last, ...spread(last + HOUR, DAY_AGO, MAX_PAGES * PAGE + 500)] });
    w.io.store = () => true; // 這裡只數請求
    const b = open(newFile(), w.latest(), new Map([w.known("c1", 0)]));
    await b.run(MAX_PAGES * 2, w.io);
    assert.equal(w.requests, MAX_PAGES);
    assert.equal(b.gaps.length, 1);
  }

  // 伺服器只剩一部分：講清楚從哪裡缺到哪裡，重開還在，也不再重查。
  {
    const old = now - 20 * 24 * HOUR;
    const keep = now - 13 * 24 * HOUR;
    const w = world({ c1: spread(keep, DAY_AGO, 60) });
    const f = newFile();
    const known = new Map([["c1", { time: old, id: "舊的" }]]);
    const b = open(f, w.latest(), known);
    warned.length = 0;
    await b.run(20, w.io);
    assert.equal(w.saved().length, 60);
    const want = [{ chat: "c1", name: "名字c1", from: old, to: keep }];
    assert.deepEqual(b.missing, want);
    assert.equal(warned.filter((x) => x.includes("補不回來")).length, 1);
    const again = open(f, w.latest(), known);
    assert.deepEqual([again.missing, again.found], [want, 0]);
  }

  // 讀到空的，或很舊的聊天室連不上：先重試幾次，都不行才說補不回來。沒有自己紀錄的聊天室也要說。
  for (const mode of ["空的", "連不上"]) {
    const old = now - 16 * 24 * HOUR;
    const w = world({ c1: [old], new1: [old] });
    const b = open(newFile(), w.latest(), new Map([["c1", { time: old - HOUR, id: "舊的" }]]));
    if (mode === "空的") for (const ms of w.server.values()) ms.length = 0;
    else w.down = true;
    for (let i = 0; i < GIVE_UP_AFTER * 2; i++) {
      assert.deepEqual([b.gaps.length, b.missing.length], [2, 0], `${mode} 第 ${i} 次`);
      await b.run(10, w.io);
      const n = w.requests;
      if (i % 2) { await b.run(10, w.io); assert.equal(w.requests, n, "還沒到時間不能又去敲"); b.gaps.forEach((g) => g.retryAt = 0); }
    }
    await b.run(10, w.io);
    await b.run(10, w.io);
    assert.deepEqual([b.gaps.length, b.missing.map((m) => m.chat)], [0, ["c1", "new1"]], mode);
  }

  // 沒紀錄過的聊天室（離線時才有人第一次傳來）：補回來，翻到底不算缺。比離線更早的不管。
  {
    const w = world({ new1: spread(last + HOUR, DAY_AGO, 3), quiet: [last - HOUR] });
    const b = open(newFile(), w.latest(), new Map([["c1", { time: last, id: "x" }]]));
    assert.equal(b.found, 1);
    await b.run(10, w.io);
    assert.equal(w.saved().length, 3);
    assert.deepEqual([b.gaps, b.missing], [[], []]);
  }

  // 跟上次最後一則同一毫秒、以及前後 5 秒內的：發現得了，也補得到。上次那則就是聊天室的第一則時，翻到底也不算缺。登入後與平常對帳都一樣。
  for (const live of [false, true]) {
    const w = world({ same: [last, last], burst: [last - HOUR, last, last + 1000, last + 2000] });
    const known = new Map([w.known("same", 0), w.known("burst", 1)]);
    const b = live ? new Backlog(newFile()) : open(newFile(), w.latest(), known, w.seen);
    if (live) b.note(w.latest(), known, w.seen);
    await b.run(10, w.io);
    assert.deepEqual(w.saved(), ["same-1", "burst-2", "burst-3"]);
    assert.deepEqual([b.gaps, b.missing], [[], []]);
  }

  // 第一次看到的聊天室只當起點：起點和更早的不補，之後的要補，同一毫秒的也算。起點在後面的頁也一樣。
  for (const n of [1, 120]) {
    const w = world({ c1: [last - 2000, last - 1000, last, ...(n > 1 ? spread(last, DAY_AGO, n) : [last + 1000])] });
    const b = new Backlog(newFile());
    b.note(w.latest(), new Map([["c1", { time: last, id: "c1-2", start: true }]]), w.seen);
    await b.run(10, w.io);
    assert.deepEqual(w.saved(), pagewise(ids(w.server.get("c1")!.slice(3))));
    assert.deepEqual([b.gaps, b.missing], [[], []]);
  }

  // 沒紀錄過的聊天室，從最後還活著的時候算起：前幾秒就有的不補。
  {
    const w = world({ c1: [last - 1000, last + 1000, DAY_AGO] });
    await open(newFile(), w.latest(), new Map([["c2", { time: last, id: "x" }]])).run(10, w.io);
    assert.deepEqual(w.saved(), ["c1-1", "c1-2"]);
  }

  // 記下缺口之前斷電：新訊息已經存檔了，重開還是要用當時的起點。
  {
    const w = world({ c1: [last, ...spread(last + HOUR, DAY_AGO, 30)] });
    const f = newFile();
    new Backlog(f).begin(new Map([w.known("c1", 0)]), w.seen);
    const end = w.known("c1", 30); // 推送來的最新一則，存了
    const b = open(f, w.latest(), new Map([end]), w.seen);
    assert.equal(b.found, 1);
    await b.run(10, w.io);
    assert.equal(w.saved().length, 29);
    assert.equal(open(f, w.latest(), new Map([end]), w.seen).found, 0, "記完就清掉");
  }

  // 最近才有動靜的要先提醒，提醒過才輪到靜靜補。讀不到的退避，不擋別人。
  {
    const w = world({ bad: [last, now - HOUR], c1: [last, ...spread(last + HOUR, now - HOUR, 30)], c2: [last, DAY_AGO] });
    const b = open(newFile(), w.latest(), new Map([w.known("bad", 0), w.known("c1", 0), w.known("c2", 0)]), w.seen);
    assert.deepEqual(b.toRing(now).map((g) => g.chat), ["bad", "c1"]);
    assert.deepEqual(b.toRing(now - 2 * HOUR), [], "剛到的先等推送");
    await b.run(10, w.io);
    assert.deepEqual(w.saved(), ["c2-1"]);
    const [bad, c1] = b.toRing(now);
    await b.fail(bad, false, w.io.nameOf);
    b.rung(c1, false);
    assert.deepEqual(b.toRing(now), []);
    await b.run(10, w.io);
    assert.equal(w.saved().length, 31);
    assert.deepEqual(b.gaps.map((g) => g.chat), ["bad"]);
  }

  // 斷線：停在原地，等一陣子再試，不連續敲。存不進去：這頁下次重來。
  {
    const w = world({ c1: [last, ...spread(last + HOUR, DAY_AGO, 30)] });
    const b = open(newFile(), w.latest(), new Map([w.known("c1", 0)]), w.seen);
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
    assert.equal(w.saved().length, 30);
    assert.equal(b.gaps.length, 0);
  }

  // 進度檔壞掉：照樣起得來，但要講。檔案不存在是第一次跑，不用講。
  const errors: string[] = [];
  const error = console.error;
  console.error = (...a: unknown[]) => void errors.push(a.join(" "));
  try {
    const offline = (x: string) => `{"gaps":[],"missing":[],"checked":{},"offline":${x}}`;
    for (const bad of [offline('[["c",null]]'), offline('[["c",{"time":"1","id":"x"}]]'), offline("[null]"), offline("{}"),
      '{"gaps":[],"missing":[],"checked":[]}', '{"gaps":[],"missing":[],"checked":{"c":null}}', '{"gaps":[', '{"gaps":{},"missing":[],"checked":{}}', '{"gaps":[{}],"missing":[],"checked":{}}', "null"]) {
      const f = newFile();
      writeFileSync(f, bad);
      errors.length = 0;
      const w = world({ c1: [last, DAY_AGO] });
      const b = open(f, w.latest(), new Map([w.known("c1", 0)]), w.seen);
      assert.equal(b.found, 1, `其他聊天室要照常：${bad}`);
      assert.equal(errors.length, 1, bad);
    }
    new Backlog(newFile());
    assert.equal(errors.length, 1);
  } finally { console.error = error; }
} finally {
  console.warn = warn;
  rmSync(dir, { recursive: true, force: true });
}

console.log("catchup ok");
