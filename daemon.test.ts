// 補抓接在 daemon 裡的自我檢查：npx tsx daemon.test.ts
//
// 真的啟動 daemon，但 login.js 換成下面的假 LINE，不碰 LINE、不需要憑證。每一段用自己的暫存狀態目錄。
// 同一個檔有三種身分：測試本身、daemon 的 --import（換掉 login.js）、假的 login.js。
import { registerHooks } from "node:module";

const SELF = import.meta.url.split("?")[0];
const WORLD = process.env.ENIL_TEST_WORLD;

/** 假伺服器上的一則。lost：推送不會送來。edit：以編輯的形式推送。 */
interface M { id: string; chat: string; time: number; text: string; lost?: boolean; edit?: boolean }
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
  /** 每次讀歷史要多久。 */
  latency?: number;
}

// ── 假的 login.js ──
export class NeedsQrLogin extends Error {}
export const keepAuthToken = async () => {};
export async function login() {
  const { EventEmitter } = await import("node:events");
  const { appendFileSync, readFileSync } = await import("node:fs");
  let last: World = { messages: [] };
  const world = (): World => { try { last = JSON.parse(readFileSync(WORLD!, "utf8")); } catch { /* 正好在改寫 */ } return last; };
  const log = (s: string) => appendFileSync(`${WORLD}.log`, s + "\n");
  const raw = (m: M) => ({
    id: m.id, from: "u" + "a".repeat(32), to: m.chat, toType: "GROUP", text: m.text,
    createdTime: m.time, deliveredTime: m.time + 300, contentType: "NONE", contentMetadata: {},
  });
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
    obs: { uploadObjectForService() {} },
    getReqseq: async () => 1,
    square: { fetchMyEvents: async () => ({ events: [] }), fetchSquareChatEvents: async () => ({ events: [] }) },
    talk: {
      noop: async () => {},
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
            id, midType: "GROUP", unreadCount: w.unread?.[id] ?? 1, lastDeliveredMessageId: { messageId: BigInt(m.id), deliveredTime: m.time + 300 },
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
      getContacts: async ({ mids }: any) => mids.map((m: string) => ({ mid: m, displayName: "人" })),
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
        async getPassword() { try { return JSON.parse(readFileSync(process.env.ENIL_TEST_WORLD + ".ring", "utf8"))[this.id]; } catch { return null; } }
      }`);
    registerHooks({
      resolve: (spec, ctx, next) => spec === "./login.js" ? { url: `${SELF}?fake`, shortCircuit: true, format: "module" }
        : spec === "@napi-rs/keyring" ? { url: RING, shortCircuit: true, format: "module" } : next(spec, ctx),
    });
    // 一分鐘一次的對帳、兩頁之間的一秒、等鑰匙的重試，都縮短
    const { setInterval: every, setTimeout: after } = globalThis;
    globalThis.setInterval = ((f: () => void, ms: number) => every(f, ms === 60_000 ? 250 : ms)) as typeof setInterval;
    globalThis.setTimeout = ((f: () => void, ms: number) => after(f, ms === 1_000 ? 5 : ms >= 10_000 && ms <= 5 * 60_000 ? 200 : ms)) as typeof setTimeout;
  }
} else {
  await test();
}

// ── 測試 ──
async function test() {
  const assert = (await import("node:assert")).default;
  const { spawn } = await import("node:child_process");
  const { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } = await import("node:fs");
  const { connect } = await import("node:net");
  const { sockPaths } = await import("./paths.js");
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
      /** 經 socket 問 daemon。 */
      ask: (req: object) => new Promise<any>((resolve, reject) => {
        let buf = "";
        const sock = connect(sockPaths(dir)[0], () => sock.write(JSON.stringify(req) + "\n")).setEncoding("utf8");
        sock.on("data", (d) => { buf += d; if (buf.endsWith("\n")) { sock.destroy(); resolve(JSON.parse(buf)); } });
        sock.on("error", reject);
      }),
      /** 資料檔的內容，用來證明沒被動過。 */
      files: () => ["archive.jsonl", "storage.json", "state.enc", "catchup.json"].map((f) => existsSync(at(f)) ? readFileSync(at(f), "utf8") : undefined),
      out: () => out,
      alerts: () => existsSync(at("world.json.alerts")) ? readFileSync(at("world.json.alerts"), "utf8") : "",
      /** 狀態目錄裡含有這段文字的檔案（不算假伺服器自己的）。 */
      leaks: (text: string) => readdirSync(dir).filter((f) => !f.startsWith("world.json") && lstatSync(at(f)).isFile() && readFileSync(at(f)).includes(text)),
      start() {
        p = spawn(process.execPath, ["--import", "tsx", "--import", SELF, "daemon.ts"], {
          cwd: import.meta.dirname, env: { ...process.env, ENIL_STATE_DIR: dir, ENIL_TEST_WORLD: at("world.json"), NODE_NO_WARNINGS: "1", PATH: tools, Path: undefined },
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

  // ── 加密開著 ──
  {
    const had = msg(1, last);
    const gone = span(1, last + HOUR, now - HOUR, 30);
    const fresh = msg(1, now);
    const world = { messages: [had, ...gone] };
    const plain = account(world, [had], [1]);
    const a = account(world, [had], [1], "keyring");
    await check("加密開著：每個指令的結果跟沒開時一樣，狀態目錄搜不到內容", a, async () => {
      try {
        const results = [];
        for (const x of [plain, a]) {
          x.start();
          await x.until("補齊", () => x.ids().length >= 31);
          x.put({ messages: [had, ...gone, fresh] });
          await x.until("推送來的那則", () => x.ids().includes(fresh.id));
          await x.rounds(2);
          const replies: any = {};
          for (const req of [{ cmd: "state" }, { cmd: "chats" }, { cmd: "search", query: "假訊息" }, { cmd: "archive" }, { cmd: "history", chat: c(1), count: 60 }, { cmd: "vip" }]) {
            const r = await x.ask(req);
            assert(r.ok, JSON.stringify(r));
            replies[req.cmd] = r.data;
          }
          replies.archive.lines.sort(); // 補抓與推送的先後每次不同
          results.push({ ...replies, state: { ...replies.state, updatedAt: 0, vault: 0 } });
        }
        assert.deepEqual(results[1], results[0]);
        assert((await a.ask({ cmd: "state" })).data.vault.status === "ok");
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
      const s = (await a.ask({ cmd: "state" })).data;
      assert.deepEqual([s.login.status, s.vault.status, s.login.qrPng], ["idle", "missing", undefined]);
      for (const cmd of ["search", "archive", "history", "login", "send"]) {
        const r = await a.ask({ cmd, query: "x", chat: c(1) });
        assert.deepEqual([r.ok, r.code], [false, "vault-missing"], cmd);
      }
      const follow = await a.ask({ cmd: "archive", follow: true });
      assert.deepEqual([follow.ok, follow.code], [false, "vault-missing"]);
      assert.deepEqual(a.log(), [], "沒有鑰匙卻登入了");
      assert.deepEqual(a.files(), before);
      a.ring(true);
      await a.until("補齊", () => a.ids().length >= 21);
      assert.equal((await a.ask({ cmd: "state" })).data.vip[0].id, had.id);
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
      const wrong = await a.ask({ cmd: "unlock", passphrase: "打錯的密碼" });
      assert.equal(wrong.ok, false);
      assert.deepEqual(a.log(), []);
      const right = await a.ask({ cmd: "unlock", passphrase: PASS });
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

  if (failed.length) { console.error(`${failed.length} 項沒過`); process.exit(1); }
  console.log("daemon ok");
  process.exit(0);
}
