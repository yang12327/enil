# fork 改動紀錄

新的放上面。

## 2026-12-18　自動檢查

- 新增 `.github/workflows/test.yml`（fork 專用，不送回主倉庫）：每次推送在 Windows、macOS、Ubuntu 跑全部 `*.test.ts`，
  另在 macOS、Ubuntu 跑 TUI 的 `cargo test`。不登入 LINE，不需要 secret。

## 2026-12-16　pipe 名稱改用資料夾識別碼（QA 退回）

- 程式 commit：`8c85efa`（接在 `6d9a552` 後面，一起送回主倉庫）。
- 原本路徑轉小寫再雜湊，兩個不同的資料夾會撞名；家目錄不同時，同一個資料夾會分到兩條 pipe。
- 驗證：Windows 實測撞名的兩個資料夾同時跑、同時啟動三個只活一個、改 `USERPROFILE` 開同一個資料夾被拒。

## 2026-12-16　daemon 與 CLI 支援 Windows

- 程式 commit：`6d9a552`（可送回主倉庫）。
- 改走 named pipe，名稱跟著狀態目錄；憑證檔與 `state.json` 換檔遇到檔案被占用會重試；`~\` 也能展開。
- 新增 `paths.test.ts`；`line.test.ts` 在 Windows 跳過 0600 權限位元的檢查（原本唯一不過的一項）。
- 驗證：Windows 11、Node 24，未登入狀態實測。Linux／macOS 只有單元測試，沒有實機測過。
