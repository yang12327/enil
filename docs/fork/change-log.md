# fork 改動紀錄

新的放上面。

## 2026-12-16　daemon 與 CLI 支援 Windows

- 程式 commit：`6d9a552`（可送回主倉庫）。
- 改走 named pipe，名稱跟著狀態目錄；憑證檔與 `state.json` 換檔遇到檔案被占用會重試；`~\` 也能展開。
- 新增 `paths.test.ts`；`line.test.ts` 在 Windows 跳過 0600 權限位元的檢查（原本唯一不過的一項）。
- 驗證：Windows 11、Node 24，未登入狀態實測。Linux／macOS 只有單元測試，沒有實機測過。
