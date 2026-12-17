# fork 專案記憶

只記這個 fork 自己的決定。程式為什麼長這樣寫在 `CLAUDE.md`，那份會跟主倉庫同步。

## 分支與送回主倉庫

- `origin` 是 fork（yang12327/enil），`upstream` 是主倉庫（Unayung/enil）。PR 開往 fork 的 `develop`。
- `docs/fork/` 只屬於 fork，一律單獨一個 commit，送回主倉庫時不挑它。
- 會送回主倉庫的程式不放個人路徑，也不放特定用戶端專屬的東西；README 可以拿外部用戶端當例子。

## Windows 支援（2026-12-16）

- 範圍是 daemon 與 CLI。不含 TUI、系統通知、開機自動啟動。
- pipe 名稱：預設狀態目錄是 `\\.\pipe\enil-default`，其他是 `enil-<資料夾識別碼>`
  （磁碟序號＋檔案編號，不比對路徑字串）。預設資料夾兩條都聽，識別碼那條用來擋第二個 daemon。預設值要跟
  enil-web gateway 的預設值一致，改名要兩邊一起改。
- 平台差異收在 `paths.ts`：`sockPaths`、`replaceFile`、`expandHome`、`IS_WINDOWS`。
- 還沒驗證：登入後的收送訊息與憑證輪替（這次不登入 LINE）、Linux／macOS 實機。
- 已知限制：推送失效時 daemon 會結束自己，Windows 沒有東西幫忙重開（README 有迴圈寫法）；
  pipe 名稱整台電腦共用，兩個 Windows 使用者都用預設目錄會撞名。

## 存檔（2026-12-18）

- 讀寫只走 `archive.ts` 的 `archiveLines()`、`appendArchive()`。之後的搜尋、匯入、加密都接在這裡。
- 編輯過的訊息：取最後一個解得開的版本，全部都解不開才取最後一筆；時間用第一筆。LINE 的編輯事件帶的是原本時間還是編輯時間，還沒用真資料確認。
- 搜尋與匯出在 `search.ts`。TUI 問 daemon 的 `search`，只有舊 daemon 或 daemon 沒開時才自己讀檔。
- `--since` 從第一則不早於它的那行起全給，不逐行比時間：編輯與補抓的訊息時間舊、寫得晚，逐行比會漏。
  代價是會重送收過的行，接的人自己處理重複，而且不能只用 `id`（會丟掉編輯）。
- 遠端入口（TCP）可以 `search`，不能 `archive`。
- 快取只用檔案大小判斷要不要重讀。外部把存檔改成一樣大的內容偵測不到，要重開 daemon。
- 既有問題，還沒修：往前翻頁時，同一時刻有多則訊息會漏或重複。排到匯入（D9 的「同一分鐘很多則時翻頁不卡住」）一起修。
