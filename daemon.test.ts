// daemon 整機的自我檢查：補抓、官方帳號、社群。npx tsx daemon.test.ts
//
// 真的啟動 daemon，但 login.js 換成下面的假 LINE，不碰 LINE、不需要憑證。每一段用自己的暫存狀態目錄。
// 同一個檔有三種身分：測試本身、daemon 的 --import（換掉 login.js）、假的 login.js。
import { registerHooks } from "node:module";

const SELF = import.meta.url.split("?")[0];
const WORLD = process.env.ENIL_TEST_WORLD;

/** 假伺服器上的一則。lost：推送不會送來。edit：以編輯的形式推送。 */
interface M { id: string; chat: string; time: number; text: string; lost?: boolean; edit?: boolean; image?: boolean }
interface World {
  messages: M[];
  /** 讀歷史會出錯的聊天室。 */
  bad?: string[];
  /** 聊天室清單拿不到。 */
  noList?: boolean;
  /** 各聊天室的未讀數，沒寫的是 1。 */
  unread?: Record<string, number>;
  /** 拿清單要多久。 */
  listLatency?: number;
  /** 社群聊天室的訊息，舊到新。 */
  square?: M[];
  /** 這次讀社群聊天室會出的錯：expired 是位置失效（沒帶位置的照常），offline 是連不上。 */
  squareError?: "expired" | "offline";
  /** 圖片下載卡住。 */
  imageStuck?: boolean;
  /** 下載會失敗的圖片。 */
  badImage?: string;
  /** 各社群聊天室讀一次要多久。 */
  squareLatency?: Record<string, number>;
  /** 官方帳號的 mid。 */
  official?: string[];
  /** 每次讀歷史要多久。 */
  latency?: number;
}

// ── 假的 login.js ──
export class NeedsQrLogin extends Error {}
export const keepAuthToken = async () => {};
let credentials: any; // 真的也是整個 process 共用一個
export async function login() {
  const { EventEmitter } = await import("node:events");
  const { appendFileSync, readFileSync } = await import("node:fs");
  // 跟真的一樣先讀憑證，解不開就在這裡丟錯
  const { SafeFileStorage } = await import("./storage.js");
  const { STORAGE_FILE } = await import("./paths.js");
  await (credentials ??= new SafeFileStorage(STORAGE_FILE)).get("refreshToken");
  let last: World = { messages: [] };
  const world = (): World => { try { last = JSON.parse(readFileSync(WORLD!, "utf8")); } catch { /* 正好在改寫 */ } return last; };
  const log = (s: string) => appendFileSync(`${WORLD}.log`, s + "\n");
  const raw = (m: M) => ({
    id: m.id, from: "u" + "a".repeat(32), to: m.chat, toType: "GROUP", text: m.text,
    createdTime: m.time, deliveredTime: m.time + 300, contentType: m.image ? "IMAGE" : "NONE", contentMetadata: {},
  });
  const expired = () => { throw Object.assign(new Error("Request internal failed"), { data: { errorCode: "ILLEGAL_ARGUMENT" } }); };
  const client: any = new EventEmitter();
  client.getMyProfile = async () => ({ mid: "ume", displayName: "我" });
  client.listen = () => {
    const had = new Set(world().messages.map((m) => m.id + m.text));
    setInterval(() => {
      for (const m of world().messages) {
        if (had.has(m.id + m.text)) continue;
        had.add(m.id + m.text);
        if (!m.lost) client.emit(m.edit ? "message:edit" : "message", { raw: raw(m) });
      }
    }, 20);
  };
  client.base = Object.assign(new EventEmitter(), {
    e2ee: { decryptByKeyMaterial() {} },
    obs: { uploadObjectForService() {}, async downloadMessageData({ messageId }: any) {
      log("image");
      while (world().imageStuck) await new Promise((r) => setTimeout(r, 20));
      if (world().badImage === messageId) throw new Error("抓不到");
      return new Blob(["圖"]);
    } },
    getReqseq: async () => 1,
    square: {
      getJoinedSquares: async () => ({ squares: [{ mid: "s1", name: "社群甲" }] }),
      // 第一次（沒有游標）會重播聊天室的資料，跟真的一樣
      fetchMyEvents: async ({ syncToken }: any) => syncToken && world().squareError === "expired" ? expired() : ({
        syncToken: "x",
        events: syncToken ? [] : [...new Set((world().square ?? []).map((m) => m.chat))].map((m) => ({
          payload: { notifiedCreateSquareChatMember: { chat: { squareChatMid: m, squareMid: "s1", name: "聊天室" + m.slice(-1) } }, notifiedUpdateSquare: { square: { mid: "s1", name: "社群甲" } } },
        })),
      }),
      async fetchSquareChatEvents({ squareChatMid, syncToken, limit }: any) {
        const ms = (world().square ?? []).filter((m) => m.chat === squareChatMid);
        const at = Number(syncToken ?? 0);
        log(`square ${squareChatMid} ${at}`);
        const { squareError: bad, squareLatency: slow } = world();
        await new Promise((r) => setTimeout(r, slow?.[squareChatMid] ?? 0));
        if (bad === "offline") throw new Error("fetch failed");
        if (bad === "expired" && syncToken) expired();
        const got = ms.slice(at, at + limit);
        return { syncToken: String(at + got.length), events: got.map((m) => ({ payload: { receiveMessage: { squareMessage: { message: { ...raw(m), from: "p" + "a".repeat(32) } } } } })) };
      },
      markAsRead: async () => log("read"),
    },
    talk: {
      noop: async () => {},
      sendChatChecked: async () => log("read"),
      async getMessageBoxes() {
        const w = world();
        log("list");
        await new Promise((r) => setTimeout(r, w.listLatency ?? 0));
        log("listed");
        if (w.noList) throw new Error("清單拿不到");
        const by = new Map<string, M>();
        for (const m of w.messages) if (!((by.get(m.chat)?.time ?? 0) > m.time)) by.set(m.chat, m);
        return {
          hasNext: false,
          messageBoxes: [...by].map(([id, m]) => ({
            id, midType: id[0] === "u" ? "USER" : "GROUP", unreadCount: w.unread?.[id] ?? 1, lastDeliveredMessageId: { messageId: BigInt(m.id), deliveredTime: m.time + 300 },
          })),
        };
      },
      async getPreviousMessagesV2WithRequest({ request: q }: any) {
        const w = world();
        // 先決定內容再延遲：模擬舊的那頁在路上時，訊息剛好被編輯
        const ms = w.messages.filter((m) => m.chat === q.messageBoxId);
        const end = ms.findIndex((m) => m.id === String(q.endMessageId.messageId)) + 1;
        const page = ms.slice(Math.max(0, end - q.messagesCount), end).reverse().map(raw);
        log(`start ${q.messageBoxId} ${q.messagesCount}`);
        await new Promise((r) => setTimeout(r, w.latency ?? 5));
        log(`end ${q.messageBoxId} ${q.messagesCount}`);
        if (w.bad?.includes(q.messageBoxId)) throw new Error("讀不到");
        return page;
      },
      getChats: async ({ chatMids }: any) => ({ chats: chatMids.map((m: string) => ({ chatMid: m, chatName: "群" + Number(m.slice(1)) })) }),
      getAllContactIds: async () => [...new Set(world().messages.map((m) => m.chat))].filter((m) => m[0] === "u"),
      async getContacts({ mids }: any) {
        log("contacts");
        return mids.map((m: string) => ({ mid: m, displayName: "人", capableBuddy: world().official?.includes(m) ?? false }));
      },
    },
  });
  return client;
}

if (WORLD) {
  if (!import.meta.url.includes("?")) {
    // 假的系統保管處：ring.json 是 { id: 鑰匙 }，沒有這個檔就是裡面沒有鑰匙
    const RING = "data:text/javascript," + encodeURIComponent(`import { readFileSync } from "node:fs";
      export class AsyncEntry {
        constructor(service, id) { this.id = id; }
        async getPassword() { await new Promise((r) => setTimeout(r, Number(process.env.ENIL_TEST_RING_MS ?? 0))); try { return JSON.parse(readFileSync(process.env.ENIL_TEST_WORLD + ".ring", "utf8"))[this.id]; } catch { return null; } }
      }`);
    registerHooks({
      resolve: (spec, ctx, next) => spec === "./login.js" ? { url: `${SELF}?fake`, shortCircuit: true, format: "module" }
        : spec === "@napi-rs/keyring" ? { url: RING, shortCircuit: true, format: "module" } : next(spec, ctx),
    });
    // 一分鐘一次的對帳、十秒一次的社群、兩頁之間的一秒、等鑰匙的重試，都縮短
    const { setInterval: every, setTimeout: after } = globalThis;
    globalThis.setInterval = ((f: () => void, ms: number) => every(f, ms === 60_000 ? 250 : ms === 10_000 ? 1_000 : ms)) as typeof setInterval;
    globalThis.setTimeout = ((f: () => void, ms: number) => after(f, ms === 1_000 ? 5 : ms >= 10_000 && ms <= 5 * 60_000 ? 200 : ms)) as typeof setTimeout;
  }
} else {
  await test();
}

// ── 測試 ──
async function test() {
  const assert = (await import("node:assert")).default;
  const { spawn } = await import("node:child_process");
  const { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } = await import("node:fs");
  const { connect } = await import("node:net");
  const { newKey, vaultOf, wrapKey, keyId } = await import("./vault-format.js");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const HOUR = 3600_000;
  const now = Date.now();
  const c = (n: number) => "c" + String(n).padStart(32, "0");
  let seq = 1000;
  const msg = (chat: number, time: number, x: Partial<M> = {}): M => {
    const id = String(++seq);
    return { id, chat: c(chat), time: Math.round(time), text: `假訊息${id}`, ...x };
  };
  const span = (chat: number, a: number, b: number, n: number) => Array.from({ length: n }, (_, i) => msg(chat, a + (b - a) * i / (n - 1)));
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  /** 一個假帳號：伺服器上有什麼、關機前收到過什麼、誰是 VIP。 */
  function account(world: World, received: M[], vip: number[] = [], store?: "keyring") {
    const dir = mkdtempSync(join(tmpdir(), "enil-daemon-"));
    const at = (f: string) => join(dir, f);
    const put = (w: World) => {
      writeFileSync(at("w.tmp"), JSON.stringify(world = w));
      for (let i = 0; ; i++) try { return renameSync(at("w.tmp"), at("world.json")); } catch (err) { if (i > 50) throw err; } // Windows：正被讀著
    };
    put(world);
    const key = newKey();
    const vault = vaultOf(key);
    const id = `test-${keyId(key)}`;
    const ring = (on: boolean) => on ? writeFileSync(at("world.json.ring"), JSON.stringify({ [id]: key.toString("base64") })) : rmSync(at("world.json.ring"), { force: true });
    const config = (x: object) => writeFileSync(at("vault.json"), JSON.stringify({ v: 1, id, kid: keyId(key), on: true, ...x }));
    if (store) { config({ store }); ring(true); }
    const sealed = (s: string) => store ? vault.seal("archive", s) : s;
    writeFileSync(at("archive.jsonl"), received.map((m) => sealed(JSON.stringify({ id: m.id, chat: m.chat, from: "u", fromName: "人", text: m.text, time: m.time, contentType: "NONE" })) + "\n").join(""));
    // 系統通知換成假的：記下內容，不要真的跳出來
    const tools = at("tools");
    mkdirSync(tools);
    for (const name of ["notify-send", "osascript"]) writeFileSync(join(tools, name), `#!/bin/sh\necho "$@" >> "${at("world.json.alerts")}"\n`, { mode: 0o755 });
    writeFileSync(at("vip"), vip.map(c).join("\n") + "\n");
    writeFileSync(at("overlay-ok"), ""); // 當成有彈窗在畫，不要真的跳系統通知
    let p: ReturnType<typeof spawn> | undefined;
    let out = "";
    const a = {
      dir, at, put, ring, vault,
      /** 改成用開機密碼保管鑰匙。 */
      usePassphrase: async () => config({ store: "passphrase", wrapped: await wrapKey(PASS, key, `enil-vault 1 ${id} ${keyId(key)}`) }),
      /** 資料檔的內容，用來證明沒被動過。 */
      files: () => ["archive.jsonl", "storage.json", "state.enc", "catchup.json"].map((f) => existsSync(at(f)) ? readFileSync(at(f), "utf8") : undefined),
      out: () => out,
      alerts: () => existsSync(at("world.json.alerts")) ? readFileSync(at("world.json.alerts"), "utf8") : "",
      /** 狀態目錄裡含有這段文字的檔案（不算假伺服器自己的）。 */
      leaks: (text: string) => readdirSync(dir).filter((f) => {
        try { return !f.startsWith("world.json") && lstatSync(at(f)).isFile() && readFileSync(at(f)).includes(text); }
        catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") return false; throw err; } // daemon 剛換名的暫存檔
      }),
      start(extra: object = {}) {
        p = spawn(process.execPath, ["--import", "tsx", "--import", SELF, "daemon.ts"], {
          cwd: import.meta.dirname, env: { ...process.env, ENIL_STATE_DIR: dir, ENIL_TEST_WORLD: at("world.json"), NODE_NO_WARNINGS: "1", PATH: tools, Path: undefined, ...extra },
        });
        for (const s of [p.stdout!, p.stderr!]) s.on("data", (d) => out += d);
      },
      /** 像斷電一樣直接關掉。 */
      async stop() {
        if (!p || p.exitCode !== null || p.signalCode !== null) return;
        const gone = new Promise((r) => p!.once("exit", r));
        p.kill("SIGKILL");
        await gone;
      },
      archive: () => readFileSync(at("archive.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(store ? vault.open("archive", l) : l) as M),
      ids: () => a.archive().map((m) => m.id),
      log: () => existsSync(at("world.json.log")) ? readFileSync(at("world.json.log"), "utf8").split("\n").filter(Boolean) : [],
      /** 照 socket 的契約問一次，回整個回應。 */
      request: (req: object) => new Promise<any>((resolve, reject) => {
        let buf = "";
        const s = connect(/👂 (.+)/.exec(out)![1].trim(), () => s.write(JSON.stringify(req) + "\n"));
        s.on("error", reject).on("data", (d) => {
          buf += d;
          if (!buf.includes("\n")) return;
          s.destroy();
          resolve(JSON.parse(buf));
        });
      }),
      /** 只要內容，失敗就丟錯。 */
      async ask(req: object) {
        const r = await a.request(req);
        if (!r.ok) throw new Error(r.error);
        return r.data;
      },
      /** 開一條訂閱，收到的事件都放進回傳的陣列。 */
      subscribe() {
        const events: { event: string; data: any }[] = [];
        let buf = "";
        const s = connect(/👂 (.+)/.exec(out)![1].trim(), () => s.write('{"cmd":"subscribe"}\n'));
        s.on("error", () => {}).on("data", (d) => {
          buf += d;
          for (let nl; (nl = buf.indexOf("\n")) >= 0; buf = buf.slice(nl + 1)) events.push(JSON.parse(buf.slice(0, nl)));
        });
        return events;
      },
      state: () => { try { return JSON.parse(readFileSync(at("state.json"), "utf8")); } catch { return {}; } },
      async until(what: string, ok: () => boolean, ms = 20_000) {
        for (const end = Date.now() + ms; !ok(); await sleep(30)) if (Date.now() > end) assert.fail(`等不到：${what}\n${out}`);
      },
      /** 再跑完幾輪對帳。 */
      async rounds(n: number) { const had = a.log().filter((l) => l === "list").length; await a.until("對帳", () => a.log().filter((l) => l === "list").length >= had + n); },
    };
    return a;
  }
  const PASS = "開機用的 假密碼 甲乙丙丁";
  type Account = ReturnType<typeof account>;
  const failed: string[] = [];
  async function check(name: string, a: Account, run: () => Promise<void>) {
    try { await run(); console.log("過　", name); }
    catch (err) { failed.push(name); console.log("沒過", name, "\n", (err as Error).message.slice(0, 1500)); }
    finally { await a.stop(); rmSync(a.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  }
  const sorted = (x: string[]) => [...x].sort();
  const last = now - 72 * HOUR;

  {
    const had = msg(1, last);
    const gone = span(1, last + HOUR, now - 2 * HOUR, 120);
    const a = account({ messages: [had, ...gone], noList: true }, [had]);
    await check("登入後清單還沒拿到就斷電：重開仍補得齊", a, async () => {
      a.start();
      await a.until("登入", () => a.state().login?.status === "ok");
      await a.rounds(1);
      const fresh = msg(1, now - 60_000);
      a.put({ messages: [had, ...gone, fresh], noList: true });
      await a.until("推送來的那則存檔", () => a.ids().includes(fresh.id));
      await a.stop();
      a.put({ messages: [had, ...gone, fresh] });
      a.start();
      await a.until("補齊", () => a.ids().length >= 122);
      assert.deepEqual(sorted(a.ids()), sorted([had, ...gone, fresh].map((m) => m.id)));
    });
  }
  {
    const had = msg(1, last);
    const gone = span(1, now - 3 * HOUR, now - HOUR, 4);
    const a = account({ messages: [had, ...gone] }, [had]);
    await check("補抓時存檔寫不進去：缺口留著，能寫了就補齊", a, async () => {
      chmodSync(a.at("archive.jsonl"), 0o400);
      a.start();
      await a.until("試過一次", () => a.log().some((l) => l.startsWith("end") && l.endsWith(" 10")));
      await a.rounds(2);
      assert.equal(a.ids().length, 1);
      chmodSync(a.at("archive.jsonl"), 0o600);
      await a.until("補齊", () => a.ids().length >= 5, 8_000);
      assert.deepEqual(sorted(a.ids()), sorted([had, ...gone].map((m) => m.id)));
    });
  }
  {
    const bad = Array.from({ length: 10 }, (_, i) => i + 1);
    const server = [...bad.flatMap((n) => [msg(n, last), msg(n, now - HOUR)]), msg(20, last), ...span(20, last + HOUR, now - 30 * HOUR, 60)];
    const a = account({ messages: server, bad: bad.map(c), latency: 60 }, server.filter((m) => m.time === Math.round(last)));
    await check("十個聊天室一直讀不到：不每輪重敲，其他的照補，對帳不重疊", a, async () => {
      a.start();
      await a.until("其他聊天室補齊", () => a.ids().length >= 11 + 60, 8_000);
      await a.rounds(3);
      const reads = a.log().filter((l) => l.endsWith(" 10") || l.endsWith(" 50"));
      for (const n of bad) assert.equal(reads.filter((l) => l.startsWith(`start ${c(n)} `)).length, 1);
      let open = 0;
      for (const l of reads) { open += l.startsWith("start") ? 1 : -1; assert.ok(open <= 1, "兩輪對帳重疊了"); }
    });
  }
  {
    const had = msg(1, last);
    const gone = span(1, last + HOUR, now - 30 * HOUR, 5);
    const a = account({ messages: [had, ...gone], latency: 600 }, [had]);
    await check("補抓途中先收到編輯：舊內容不蓋過編輯後的", a, async () => {
      a.start();
      await a.until("開始翻頁", () => a.log().some((l) => l.startsWith("start") && l.endsWith(" 50")));
      const edit = { ...gone[2], text: "編輯後", edit: true };
      a.put({ messages: [had, ...gone.map((m) => m === gone[2] ? edit : m)] });
      await a.until("補齊", () => new Set(a.ids()).size >= 6);
      assert.equal(a.archive().filter((m) => m.id === edit.id).at(-1)!.text, "編輯後");
    });
  }
  {
    const had = msg(1, last);
    const gone = [...span(1, last + HOUR, now - 60_000, 60), msg(1, Date.now() - 2_000)];
    const a = account({ messages: [had, ...gone] }, [had], [1]);
    await check("最後一則剛到：等寬限過了先提醒最近 10 則，其餘靜靜補", a, async () => {
      a.start();
      await a.until("補齊", () => a.ids().length >= 62, 40_000);
      await a.rounds(1);
      assert.deepEqual(sorted(a.ids()), sorted([had, ...gone].map((m) => m.id)));
      assert.deepEqual(a.state().vip.map((v: M) => v.id), gone.slice(-10).map((m) => m.id));
    });
  }
  {
    const others = Array.from({ length: 55 }, (_, i) => msg(i + 1, now - 10 * 60_000 + i));
    const had = msg(99, last);
    const a = account({ messages: [had, ...others] }, [had, ...others], []);
    await check("睡很久醒來：排在第 51 名以後的聊天室也補得到", a, async () => {
      a.start();
      await a.until("登入", () => a.state().login?.status === "ok");
      await a.rounds(2);
      const gone = span(99, last + HOUR, now - HOUR, 70).map((m) => ({ ...m, lost: true }));
      a.put({ messages: [had, ...gone, ...others] });
      await a.until("補齊", () => a.ids().length >= 56 + 70, 8_000);
      assert.equal(new Set(a.ids()).size, a.ids().length);
    });
  }
  {
    const all = [1, 2, 3].flatMap((n) => span(n, last, now - n * HOUR, 5));
    const a = account({ messages: all }, all);
    await check("沒有缺口：除了清單與預覽，不多發請求", a, async () => {
      a.start();
      await a.until("登入", () => a.state().login?.status === "ok");
      await a.rounds(3);
      assert.deepEqual(a.log().filter((l) => l.startsWith("start") && !l.endsWith(" 1")), []);
      assert.equal(a.ids().length, all.length);
    });
  }

  {
    const others = Array.from({ length: 55 }, (_, i) => msg(i + 1, now - 10 * 60_000 + i));
    const had = [msg(98, last), msg(99, last)];
    const gone = [msg(98, now - HOUR), msg(99, now - HOUR)];
    // 清單慢一點，補進來的聊天室才不會馬上被下一份清單換掉
    const a = account({ messages: [...had, ...gone, ...others], unread: { [c(98)]: 0, [c(99)]: 10 }, listLatency: 1_500 }, [...had, ...others], [98, 99]);
    await check("補第 51 名以後的聊天室：未讀數用伺服器給的", a, async () => {
      a.start();
      const chat = (n: number) => a.state().chats?.find((x: any) => x.mid === c(n));
      await a.until("兩個都補進來", () => !!chat(98)?.lastText && !!chat(99)?.lastText);
      const s = a.state();
      assert.deepEqual([98, 99].map((n) => s.chats.find((x: any) => x.mid === c(n)).unread), [0, 10]);
      assert.deepEqual(s.vip.map((v: M) => v.id), [gone[1].id], "手機上讀過的不留提醒");
    });
  }
  {
    const old = [msg(1, now - 62_000), msg(1, now - 61_000)];
    const a = account({ messages: old }, []);
    await check("第一次使用：之前就有的不補，之後漏的才補", a, async () => {
      a.start();
      await a.until("登入", () => a.state().login?.status === "ok");
      await a.rounds(2);
      const gone = msg(1, now - 60_000, { lost: true });
      a.put({ messages: [...old, gone] });
      await a.until("補到漏的", () => a.ids().includes(gone.id));
      await a.rounds(2);
      assert.deepEqual(a.ids(), [gone.id]);
    });
  }
  {
    const all = [msg(1, now - HOUR)];
    const a = account({ messages: all, listLatency: 900 }, all);
    await check("拿清單比對帳的間隔還久：不重疊", a, async () => {
      a.start();
      await a.until("幾份清單", () => a.log().filter((l) => l === "listed").length >= 4);
      let open = 0;
      for (const l of a.log().filter((x) => x.startsWith("list"))) { open += l === "list" ? 1 : -1; assert.ok(open <= 1, "同時拿了兩份清單"); }
    });
  }

  {
    const [shop, friend] = ["u" + "1".repeat(32), "u" + "2".repeat(32)];
    const all = [shop, friend, c(1)].map((chat, i) => msg(1, now - HOUR + i, { chat }));
    const a = account({ messages: all, official: [shop] }, all);
    await check("官方帳號：聊天室與好友都標得出來，其他的沒有這個欄位，不多問 LINE", a, async () => {
      a.start();
      await a.until("登入", () => a.state().login?.status === "ok");
      const marked = (list: any[]) => Object.fromEntries(list.map((x) => [x.mid, "official" in x ? x.official : "沒有"]));
      assert.deepEqual(marked(await a.ask({ cmd: "chats" })), { [shop]: true, [friend]: "沒有", [c(1)]: "沒有" });
      const asked = a.log().filter((l) => l === "contacts").length;
      assert.deepEqual(marked(await a.ask({ cmd: "contacts" })), { [shop]: true, [friend]: "沒有" });
      assert.equal(a.log().filter((l) => l === "contacts").length, asked);
      const s = await a.ask({ cmd: "state" });
      assert.ok(s.features.includes("official"));
      assert.ok(!("features" in a.state()), "state.json 的格式不變");
    });
  }

  // 社群。房間 1 的事件多到從頭翻 20 頁翻不完；房間 2 很短；房間 3 只有存檔知道。
  const room = (n: number) => "m" + String(n).padStart(32, "0");
  const square = [
    ...span(1, now - 50 * HOUR, now - HOUR, 2_350).map((m) => ({ ...m, chat: room(1) })),
    ...span(1, now - 5 * HOUR, now - 2 * HOUR, 30).map((m) => ({ ...m, chat: room(2) })),
  ];
  const big = square.filter((m) => m.chat === room(1)).map((m) => m.id);
  const polled = (a: Account) => a.until("社群追到最新", () => a.log().filter((l) => l === `square ${room(2)} 30`).length > 1 && a.log().includes(`square ${room(1)} 2350`));
  {
    const a = account({ messages: [], square }, []);
    await check("社群：既有的 squares、squareHistory 回傳不變", a, async () => {
      a.start();
      await a.until("登入", () => a.state().login?.status === "ok");
      await polled(a);
      assert.deepEqual(await a.ask({ cmd: "squares" }), [{ mid: "s1", type: "SQUARE", name: "社群甲", unread: 0, lastTime: 0 }]);
      const got = await a.ask({ cmd: "squareHistory", chat: room(2), count: 2 });
      assert.deepEqual(got, square.slice(-2).map((m) => ({
        id: m.id, chat: room(2), from: "p" + "a".repeat(32), fromName: "paaaaaaa", text: m.text, time: m.time,
        contentType: "NONE", decryptFailed: false, hasMedia: false, chatName: "聊天室2",
      })));
    });
  }
  const reads = (a: Account, n: number) => a.log().filter((l) => l.startsWith(`square ${room(n)} `)).map((l) => Number(l.split(" ")[2]));
  const pages = async (a: Account, n: number) => {
    const all: string[] = [];
    for (let before: string | undefined; ;) {
      const page: M[] = await a.ask({ cmd: "squareRead", chat: room(n), count: 70, before });
      if (!page.length) return all;
      all.unshift(...page.map((m) => m.id));
      before = page[0].id;
    }
  };
  const got = (events: { event: string; data: any }[], id: string) => events.filter((e) => e.event === "square-message" && e.data.id === id).length;
  {
    // 存檔裡零星有幾則，中間缺的等追到最新才補得齊
    const a = account({ messages: [], square, squareLatency: { [room(1)]: 40 } }, [2_000, 2_300, 2_340].map((i) => square[i]));
    await check("社群：一開機就連開很多則的聊天室，不多問 LINE、不給中段，追完後第一頁不漏", a, async () => {
      a.start();
      await a.until("登入", () => a.state().login?.status === "ok");
      const events = a.subscribe();
      const some = [2_000, 2_300, 2_340].map((i) => big[i]);
      let early = 0;
      for (; !events.some((e) => e.event === "square-ready" && e.data.chat === room(1)); await sleep(20)) {
        const ids = await pages(a, 1);
        if (ids.length > 3) break; // 剛好追完，事件還在路上
        assert.deepEqual(ids, some);
        early++;
        const r = await a.ask({ cmd: "squareHistory", chat: room(1), count: 5 }).catch((err) => err);
        if (r instanceof Error) assert.match(r.message, /還在讀|還沒看過/);
        else assert.equal(r.at(-1).id, big.at(-1), "不給中段");
      }
      assert.ok(early > 10 && reads(a, 1).includes(1_500), `${early}`);
      await a.until("追完的事件", () => events.some((e) => e.event === "square-ready" && e.data.chat === room(1)));
      assert.deepEqual((await a.ask({ cmd: "squareRead", chat: room(1), count: 50 })).map((m: M) => m.id), big.slice(-50));
      assert.deepEqual(await pages(a, 1), [big[2_000], ...big.slice(-300)]);
      assert.deepEqual((await a.ask({ cmd: "squareHistory", chat: room(1), count: 5 })).map((m: M) => m.id), big.slice(-5));
      // 輪詢自己從頭到尾讀一遍：0、100、…、2300、2350，每個位置只問一次
      const asked = reads(a, 1).filter((at) => at < 2_350);
      assert.deepEqual(asked, Array.from({ length: 24 }, (_, i) => i * 100));
      await assert.rejects(a.ask({ cmd: "squareHistory", chat: room(9) }), /還沒看過/);
      await assert.rejects(a.ask({ cmd: "squareRead", chat: room(1), before: "0" }), /翻頁起點已失效/);
      const had = reads(a, 1).length;
      await a.until("再輪詢兩次", () => reads(a, 1).length >= had + 2);
      assert.equal(events.filter((e) => e.event === "square-ready" && e.data.chat === room(1)).length, 1, "追完只說一次");
    });
  }
  {
    const a = account({ messages: [], square }, []);
    await check("社群：一輪比間隔久，同一則只通知、只存一次，不等比較慢的聊天室", a, async () => {
      a.start();
      await a.until("登入", () => a.state().login?.status === "ok");
      const events = a.subscribe();
      await polled(a);
      const fresh = msg(1, Date.now(), { chat: room(1) });
      // 兩個都比一秒的間隔久，房間 2 排在後面
      a.put({ messages: [], square: [...square, fresh], squareLatency: { [room(1)]: 1_300, [room(2)]: 4_000 } });
      const slow = reads(a, 2).length;
      await a.until("新訊息", () => got(events, fresh.id) > 0);
      const at = Date.now();
      await a.until("房間 2 又讀了兩次", () => reads(a, 2).length >= slow + 2);
      assert.ok(Date.now() - at > 2_000, "沒有等房間 2");
      assert.equal(got(events, fresh.id), 1);
      assert.equal(a.ids().filter((id) => id === fresh.id).length, 1);
    });
  }
  {
    const a = account({ messages: [], square }, []);
    await check("社群：位置失效就從頭追，通知過的不重推；連不上就從原來的位置再試", a, async () => {
      a.start();
      await a.until("登入", () => a.state().login?.status === "ok");
      const events = a.subscribe();
      await polled(a);
      const [one, two, three] = [0, 1, 2].map((i) => msg(1, Date.now() + i, { chat: room(1) }));
      a.put({ messages: [], square: [...square, one] });
      await a.until("第一則", () => got(events, one.id) > 0);

      a.put({ messages: [], square: [...square, one, two], squareError: "offline" });
      let had = reads(a, 1).length;
      await a.until("連不上兩輪", () => reads(a, 1).length >= had + 3);
      a.put({ messages: [], square: [...square, one, two] });
      await a.until("第二則", () => got(events, two.id) > 0);
      assert.equal(reads(a, 1).filter((at) => at === 0).length, 1, "連不上不從頭");

      a.put({ messages: [], square: [...square, one, two, three], squareError: "expired" });
      had = reads(a, 1).filter((at) => at === 0).length;
      await a.until("從頭追", () => reads(a, 1).filter((at) => at === 0).length > had);
      a.put({ messages: [], square: [...square, one, two, three] });
      await a.until("第三則", () => got(events, three.id) > 0);
      await a.until("又追到最新", () => events.filter((e) => e.event === "square-ready" && e.data.chat === room(1)).length === 2);
      assert.deepEqual([one, two, three].map((m) => got(events, m.id)), [1, 1, 1]);
      assert.deepEqual(events.filter((e) => e.event === "square-message").length, 3, "舊的沒有重推");
      assert.deepEqual(a.ids(), [one, two, three].map((m) => m.id));
      assert.deepEqual((await a.ask({ cmd: "squareRead", chat: room(1), count: 4 })).map((m: M) => m.id), [big.at(-1), one.id, two.id, three.id]);
    });
  }
  {
    const a = account({ messages: [], square }, []);
    await check("社群：位置一直被拒絕，只從頭讀一次", a, async () => {
      a.start();
      await a.until("登入", () => a.state().login?.status === "ok");
      await polled(a);
      a.put({ messages: [], square, squareError: "expired" });
      const had = reads(a, 1).length;
      await a.until("再讀六次", () => reads(a, 1).length >= had + 6);
      // 失效、從頭、下一頁又被拒絕，之後停在那裡重試
      assert.deepEqual(reads(a, 1).slice(had).filter((at) => at !== 2_350), [0, ...reads(a, 1).slice(had).filter((at) => at === 100)]);
      const one = msg(1, Date.now(), { chat: room(1) });
      const events = a.subscribe();
      a.put({ messages: [], square: [...square, one] });
      await a.until("能用了就接著讀", () => got(events, one.id) > 0);
    });
  }
  {
    const a = account({ messages: [], square }, []);
    await check("社群：圖片卡住不擋後面的訊息，抓好只補路徑、不再通知", a, async () => {
      a.start();
      await a.until("登入", () => a.state().login?.status === "ok");
      const events = a.subscribe();
      await polled(a);
      const at = Date.now();
      const images = [0, 1, 2, 3, 4].map((i) => msg(1, at + i, { chat: room(1), image: true }));
      const text = msg(1, at + 5, { chat: room(1) });
      const fresh = [...images, text].map((m) => m.id);
      const world = { messages: [], square: [...square, ...images, text], badImage: images[4].id };
      a.put({ ...world, imageStuck: true });
      await a.until("文字", () => got(events, text.id) > 0);
      assert.deepEqual(events.filter((e) => e.event === "square-message").map((e) => e.data.id), fresh, "照順序");
      assert.deepEqual(a.ids(), fresh);
      const downloads = () => a.log().filter((l) => l === "image").length;
      await a.until("開始抓圖", () => downloads() >= 3);
      await sleep(200);
      assert.equal(downloads(), 3, "同時最多抓三張");
      a.put(world);
      await a.until("圖都抓完", () => downloads() === 5 && a.ids().length === 6 + 4);
      const page: any[] = await a.ask({ cmd: "squareRead", chat: room(1), count: 6 });
      assert.deepEqual(page.map((m) => m.id), fresh);
      assert.deepEqual(page.map((m) => Boolean(m.mediaPath)), [true, true, true, true, false, false]);
      assert.equal(readFileSync(page[0].mediaPath, "utf8"), "圖");
      assert.deepEqual(fresh.map((id) => got(events, id)), [1, 1, 1, 1, 1, 1]);
    });
  }
  {
    const only = msg(1, now - 80 * HOUR, { chat: room(3) });
    const a = account({ messages: [], square }, [only]);
    writeFileSync(a.at("archive.jsonl"), JSON.stringify({ ...only, from: "pb", fromName: "小明", contentType: "NONE", chatName: "存檔裡的名字" }) + "\n");
    await check("社群：清單、翻頁、新訊息事件", a, async () => {
      a.start();
      await a.until("登入", () => a.state().login?.status === "ok");
      const events = a.subscribe();
      // 還沒問過 LINE，名字就從存檔來
      assert.deepEqual(await a.ask({ cmd: "squareChats" }), [
        { mid: room(3), type: "SQUARE", name: "存檔裡的名字", lastTime: only.time, lastText: only.text, lastFrom: "小明" },
      ]);
      await polled(a);
      assert.deepEqual((await a.ask({ cmd: "squareChats" })).slice(1).map((x: any) => [x.mid, x.name, x.squareMid, x.squareName]),
        [[room(1), "聊天室1", "s1", "社群甲"], [room(2), "聊天室2", "s1", "社群甲"]]);

      const saved = readFileSync(a.at("archive.jsonl"), "utf8");
      assert.deepEqual(await pages(a, 1), big.slice(-300), "舊到新，不重複不漏");
      assert.equal(readFileSync((await a.ask({ cmd: "download", messageId: big.at(-300) })).path, "utf8"), "圖", "只在記憶體的也下載得到");
      assert.equal(readFileSync(a.at("archive.jsonl"), "utf8"), saved, "不重寫存檔");
      assert.ok(!a.log().includes("read"), "不標已讀");
      await assert.rejects(a.ask({ cmd: "squareRead", chat: "s1" }), /m 開頭/);

      const fresh = msg(1, Date.now(), { chat: room(1) });
      a.put({ messages: [], square: [...square, fresh] });
      await a.until("新訊息事件", () => got(events, fresh.id) > 0);
      assert.deepEqual((await a.ask({ cmd: "squareRead", chat: room(1), count: 2 })).map((m: M) => m.id), [big.at(-1), fresh.id]);
      assert.equal((await a.ask({ cmd: "squareChats" }))[0].mid, room(1));
      assert.ok(!events.some((e) => e.event === "message"));
    });
  }

  // ── 加密開著 ──
  {
    const had = msg(1, last);
    const gone = span(1, last + HOUR, now - HOUR, 30);
    const fresh = msg(1, now);
    const square = { ...msg(1, last), chat: "m" + "1".repeat(32) };
    const world = { messages: [had, ...gone] };
    const plain = account(world, [had, square], [1]);
    const a = account(world, [had, square], [1], "keyring");
    await check("加密開著：每個指令的結果跟沒開時一樣，狀態目錄搜不到內容", a, async () => {
      try {
        const results = [];
        for (const x of [plain, a]) {
          x.start();
          await x.until("補齊", () => x.ids().length >= 32);
          x.put({ messages: [had, ...gone, fresh] });
          await x.until("推送來的那則", () => x.ids().includes(fresh.id));
          await x.rounds(2);
          const replies: any = {};
          for (const req of [{ cmd: "state" }, { cmd: "chats" }, { cmd: "search", query: "假訊息" }, { cmd: "archive" }, { cmd: "history", chat: c(1), count: 60 }, { cmd: "squareChats" }, { cmd: "squareRead", chat: square.chat }, { cmd: "vip" }]) {
            const r = await x.request(req);
            assert(r.ok, JSON.stringify(r));
            replies[req.cmd] = r.data;
          }
          replies.archive.lines.sort(); // 補抓與推送的先後每次不同
          results.push({ ...replies, state: { ...replies.state, updatedAt: 0, vault: 0 } });
        }
        assert.deepEqual(results[1], results[0]);
        assert((await a.request({ cmd: "state" })).data.vault.status === "ok");
        for (const text of ["假訊息", "群1"]) {
          assert.deepEqual(a.leaks(text), []);
          assert(plain.leaks(text).length > 0); // 證明上面那行真的找得到東西
        }
        // 沒有記憶體檔案系統：畫彈窗的程式看不到內容，所以一定發系統通知，內容完整
        if (!lstatSync(a.at("state.json")).isSymbolicLink()) {
          if (process.platform === "win32") assert.match(a.out(), /VIP 提醒發不出去/);
          else await a.until("通知", () => a.alerts().includes(fresh.text));
        } else assert.equal(a.alerts(), "");
      } finally { await plain.stop(); rmSync(plain.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
    });
  }
  {
    const had = msg(1, last);
    const gone = span(1, last + HOUR, now - HOUR, 20);
    const a = account({ messages: [had, ...gone] }, [had], [], "keyring");
    await check("拿不到鑰匙：不登入、檔案不變、指令說明原因；拿到後自動登入並補抓，提醒還在", a, async () => {
      writeFileSync(a.at("state.enc"), a.vault.seal("state", JSON.stringify([{ id: had.id, chat: c(1), name: "群1", from: "人", text: had.text, time: had.time }])));
      writeFileSync(a.at("storage.json"), a.vault.seal("storage", "{}"));
      const before = a.files();
      a.ring(false);
      a.start();
      await a.until("說明原因", () => /再試/.test(a.out()) && /沒有 enil 的鑰匙/.test(a.state().login?.error ?? ""));
      await sleep(1_000); // 重試過幾次
      const s = (await a.request({ cmd: "state" })).data;
      assert.deepEqual([s.login.status, s.vault.status, s.login.qrPng], ["idle", "missing", undefined]);
      for (const cmd of ["search", "archive", "history", "login", "send"]) {
        const r = await a.request({ cmd, query: "x", chat: c(1) });
        assert.deepEqual([r.ok, r.code], [false, "vault-missing"], cmd);
      }
      assert.match((await a.request({ cmd: "unlock", passphrase: PASS })).error, /不用解鎖/);
      const follow = await a.request({ cmd: "archive", follow: true });
      assert.deepEqual([follow.ok, follow.code], [false, "vault-missing"]);
      assert.deepEqual(a.log(), [], "沒有鑰匙卻登入了");
      assert.deepEqual(a.files(), before);
      a.ring(true);
      await a.until("補齊", () => a.ids().length >= 21);
      assert.equal((await a.request({ cmd: "state" })).data.vip[0].id, had.id);
    });
  }
  {
    const all = span(1, last, now - HOUR, 3);
    const a = account({ messages: all }, all, [], "keyring");
    await check("補加密還沒做完就按登入：做完才登入", a, async () => {
      writeFileSync(a.at("archive.jsonl"), readFileSync(a.at("archive.jsonl"), "utf8") + JSON.stringify({ id: "9", chat: c(1), text: "舊版留下的明文", time: 9 }) + "\n");
      a.start({ ENIL_TEST_RING_MS: "700" });
      await a.until("開始聽", () => a.out().includes("👂"));
      await a.until("拿到鑰匙", () => a.state().vault?.status === "ok");
      assert.equal((await a.ask({ cmd: "login" })).status, "starting");
      await a.until("登入", () => a.log().includes("list"));
      assert(!readFileSync(a.at("archive.jsonl"), "utf8").includes("舊版留下的明文"), "還沒補完就登入了");
    });
  }
  {
    const all = span(1, last, now - HOUR, 3);
    const a = account({ messages: all }, all, [], "keyring");
    const backup = a.dir + ".enilkey";
    await check("加密開著：啟動時補完明文；金鑰由 daemon 匯出；舊版 TUI 連進來會提醒一次", a, async () => {
      try {
        // 匯入的其中一批換不掉（這裡用同名目錄）：只講，不擋登入
        mkdirSync(a.at("imports/bad.jsonl"), { recursive: true });
        writeFileSync(a.at("imports/a.jsonl"), '{"id":"a"}\n{"text":"匯入的假訊息"}\n');
        writeFileSync(a.at("archive.jsonl"), readFileSync(a.at("archive.jsonl"), "utf8") + JSON.stringify({ id: "9", chat: c(1), text: "舊版留下的明文", time: 9 }) + "\n");
        a.start();
        await a.until("登入", () => a.state().login?.status === "ok");
        assert.deepEqual(a.leaks("舊版留下的明文"), ["archive.jsonl.plain-backup"]);
        assert(!readFileSync(a.at("imports/a.jsonl"), "utf8").includes("假訊息"));
        assert.match(a.out(), /bad\.jsonl 還有明文，這次沒轉成/);
        assert.equal((await a.ask({ cmd: "search", query: "舊版留下的明文" })).total, 1);

        assert.equal((await a.ask({ cmd: "state" })).vault.backup, "none");
        await a.ask({ cmd: "export-key", path: backup, passphrase: PASS });
        const { openBackup, readBackup } = await import("./vault-backup.js");
        assert.equal(vaultOf(await openBackup(readBackup(backup), PASS)).kid, a.vault.kid);
        assert.equal((await a.ask({ cmd: "state" })).vault.backup, "ok");
        assert.equal((await a.request({ cmd: "export-key", path: a.at("in.enilkey"), passphrase: PASS })).ok, false, "放在自己的資料夾要拒絕");
        assert(!a.out().includes(PASS));

        await a.ask({ cmd: "state" }); // CLI 沒有 viewing，不算
        await a.ask({ cmd: "state", viewing: null, sealed: true });
        assert.doesNotMatch(a.out(), /TUI 可能太舊/);
        for (let i = 0; i < 2; i++) await a.ask({ cmd: "state", viewing: null });
        assert.equal(a.out().split("TUI 可能太舊").length, 2);
        if (process.platform !== "win32") await a.until("通知", () => a.alerts().includes("TUI 可能太舊"));
      } finally { rmSync(backup, { force: true }); }
    });
  }
  {
    const all = span(1, last, now - HOUR, 3);
    const a = account({ messages: all }, all, [], "keyring");
    await check("用開機密碼：打錯不解鎖，打對就登入；重開要不要再輸入看有沒有記憶體檔案系統", a, async () => {
      await a.usePassphrase();
      a.start();
      await a.until("要密碼", () => a.state().vault?.status === "need-passphrase");
      assert.match(a.state().login.error, /unlock/);
      const wrong = await a.request({ cmd: "unlock", passphrase: "打錯的密碼" });
      assert.equal(wrong.ok, false);
      assert.deepEqual(a.log(), []);
      const right = await a.request({ cmd: "unlock", passphrase: PASS });
      assert(right.ok, right.error);
      await a.until("登入", () => a.state().login?.status === "ok");
      await a.stop();
      a.start();
      const expected = right.data.remembered ? "ok" : "need-passphrase";
      await a.until("重開後的狀態", () => a.state().vault?.status === expected && a.state().login?.status === (right.data.remembered ? "ok" : "idle"));
      assert(!a.out().includes(PASS));
      assert.deepEqual(a.leaks(PASS), []);
    });
  }

  {
    const had = msg(1, last);
    const a = account({ messages: [had] }, [had], [], "keyring");
    await check("憑證是別把鑰匙加密的：說出原因，按登入也一樣，原檔不變", a, async () => {
      writeFileSync(a.at("storage.json"), vaultOf(newKey()).seal("storage", "{}"));
      const before = readFileSync(a.at("storage.json"), "utf8");
      const why = /storage\.json）打不開.*另一把鑰匙/;
      a.start();
      await a.until("說明原因", () => a.state().login?.status === "idle" && why.test(a.state().login.error ?? ""));
      await a.ask({ cmd: "login" });
      await a.until("按登入後", () => a.state().login?.status === "error" && why.test(a.state().login.error));
      assert.deepEqual(a.log(), []);
      assert.equal(readFileSync(a.at("storage.json"), "utf8"), before);
      assert.match((await a.request({ cmd: "unlock", passphrase: PASS })).error, /不用解鎖/);
      // 照提示走：停掉、移走、重新啟動、按登入
      assert.match(a.state().login.error, /停掉 daemon、把這個檔移走、重新啟動，再按登入$/);
      await a.stop();
      renameSync(a.at("storage.json"), a.at("storage.json.old"));
      a.start();
      await a.until("重新啟動", () => a.out().split("👂").length > 2);
      await a.ask({ cmd: "login" });
      await a.until("登入", () => a.state().login?.status === "ok");
    });
  }
  {
    const all = [msg(1, last), msg(2, last)];
    const a = account({ messages: all }, all, [2], "keyring");
    await check("未讀提醒暫時讀不到：不蓋掉，讀得到後跟新的合在一起", a, async () => {
      const old = a.vault.seal("state", JSON.stringify([{ id: all[0].id, chat: c(1), name: "群1", from: "人", text: "舊提醒", time: last }]));
      mkdirSync(a.at("state.enc")); // 同名目錄：讀不了
      a.start();
      await a.until("登入", () => a.state().login?.status === "ok");
      const fresh = msg(2, now);
      a.put({ messages: [...all, fresh] });
      await a.until("新提醒", () => a.ids().includes(fresh.id));
      await a.rounds(2);
      assert(lstatSync(a.at("state.enc")).isDirectory());
      // 中間沒有檔案的空檔要很短：daemon 剛好在那時讀，會當成真的沒有
      writeFileSync(a.at("old.enc"), old);
      rmdirSync(a.at("state.enc"));
      renameSync(a.at("old.enc"), a.at("state.enc"));
      const saved = () => { try { return JSON.parse(a.vault.open("state", readFileSync(a.at("state.enc"), "utf8"))).map((v: M) => v.id).join(); } catch { return ""; } };
      await a.until("合在一起存回去", () => saved() === [all[0].id, fresh.id].join());
      assert.deepEqual((await a.ask({ cmd: "state" })).vip.map((v: M) => v.id), [all[0].id, fresh.id]);
    });
  }

  if (failed.length) { console.error(`${failed.length} 項沒過`); process.exit(1); }
  console.log("daemon ok");
  process.exit(0);
}
