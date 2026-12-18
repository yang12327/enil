// 指令檢查的自我檢查：npx tsx request.test.ts

import assert from "node:assert";
import { checkCommand } from "./request.js";

for (const remote of [true, false]) {
  for (const cmd of [undefined, null, 1, true, {}, [], ["archive"]]) {
    assert.throws(() => checkCommand(cmd, remote), /cmd 要是字串/);
  }
  checkCommand("search", remote);
  checkCommand("importedChats", remote);
}
for (const cmd of ["login", "archive", "unlock", "lock", "export-key", "export-key-confirm", "imports", "importPreview", "importRun", "importRemove", "importUploadStart", "importUploadChunk", "importUploadCancel", "exportTxt", "exportBackup", "exportChunk", "exportCancel", "importBackup"]) {
  assert.throws(() => checkCommand(cmd, true), /不能從遠端用/);
  checkCommand(cmd, false);
}

console.log("ok");
