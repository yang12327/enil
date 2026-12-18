// 收到的指令能不能做。從 daemon.ts 拆出來，才能不啟動 daemon 就測。

/**
 * 不能做就丟錯。cmd 一定要是字串 —— 後面都拿它直接比對名稱，別的型別比對結果不可靠。
 * 從手機連進來的（remote）：QR 登入要有人拿手機掃螢幕，手機自己掃不到自己；存檔不整份給出去，也不能匯入；
 * 解鎖、上鎖、匯出金鑰、匯出聊天記錄與備份只在這台電腦做。
 */
export function checkCommand(cmd: unknown, remote: boolean): asserts cmd is string {
  if (typeof cmd !== "string") throw new Error("cmd 要是字串");
  const local = ["login", "archive", "unlock", "lock", "export-key", "exportTxt", "exportBackup"].includes(cmd) || (cmd.startsWith("import") && cmd !== "importedChats");
  if (remote && local) throw new Error(`這個指令不能從遠端用：${cmd}`);
}
