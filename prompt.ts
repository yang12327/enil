// 在終端機問人。
import { createInterface } from "node:readline";
import { Writable } from "node:stream";

export const CANCELLED = "已取消";

/** 問一行。hidden：打的字不顯示。提示寫到 out：stdout 要給別的程式讀時，改用 stderr。 */
export function ask(prompt: string, hidden = false, out: NodeJS.WriteStream = process.stdout): Promise<string> {
  return new Promise((resolve, reject) => {
    out.write(prompt);
    const output = hidden ? new Writable({ write: (_c, _e, done) => done() }) : out;
    const rl = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
    rl.on("close", () => reject(new Error(CANCELLED))); // Ctrl-C、Ctrl-D；已經回答的話這行沒作用
    rl.once("line", (line) => {
      resolve(line);
      rl.close();
      if (hidden) out.write("\n");
    });
  });
}
