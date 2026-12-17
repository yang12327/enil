# fork 改動紀錄

新的放上面。

## 2026-12-18　自動檢查

- 新增 `.github/workflows/test.yml`（fork 專用，不送回主倉庫）：每次推送在 Windows、macOS、Ubuntu 跑全部 `*.test.ts`，
  另在 macOS、Ubuntu 跑 TUI 的 `cargo test`。不登入 LINE，不需要 secret。

## 2026-12-18　讀官方 LINE txt 的解析器

- 新增 `line-txt.ts` 與測試（可送回主倉庫）。純函式，還沒有接上任何指令，匯入另案做。
- 驗證：編造的假對話全過；一份真的匯出檔（一對一、繁體中文）則數與天數跟另一種算法一致，看不懂的行是 0。
- 還沒驗證：第二份真檔（手機與電腦版要各一份）、群組、英日文真檔、真檔裡的多行與收回訊息。

## 2026-12-18　存檔讀寫收進 archive.ts

- 程式 commit：`54acedd`、`6ca8738`（可送回主倉庫；後者是審查後把快取改用檔案大小判斷）。
- `daemon.ts` 不再直接碰 `archive.jsonl`；存檔留在記憶體，不再每次整份重讀。
- 修正：檔尾是半行時，下一則會黏上去一起壞掉；編輯過的訊息從存檔補回時是舊版。
- 指令的參數與回傳格式沒有改。
- 驗證：Windows 11、Node 24，用假的 LINE 連線與假資料，新舊 daemon 各跑一次比對。沒有登入 LINE，
  Linux／macOS 沒有實機測過。

## 2026-12-16　pipe 名稱改用資料夾識別碼（QA 退回）

- 程式 commit：`8c85efa`（接在 `6d9a552` 後面，一起送回主倉庫）。
- 原本路徑轉小寫再雜湊，兩個不同的資料夾會撞名；家目錄不同時，同一個資料夾會分到兩條 pipe。
- 驗證：Windows 實測撞名的兩個資料夾同時跑、同時啟動三個只活一個、改 `USERPROFILE` 開同一個資料夾被拒。

## 2026-12-16　daemon 與 CLI 支援 Windows

- 程式 commit：`6d9a552`（可送回主倉庫）。
- 改走 named pipe，名稱跟著狀態目錄；憑證檔與 `state.json` 換檔遇到檔案被占用會重試；`~\` 也能展開。
- 新增 `paths.test.ts`；`line.test.ts` 在 Windows 跳過 0600 權限位元的檢查（原本唯一不過的一項）。
- 驗證：Windows 11、Node 24，未登入狀態實測。Linux／macOS 只有單元測試，沒有實機測過。
