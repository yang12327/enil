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

## 讀官方 LINE txt（2026-12-18）

- 真的匯出檔只留在本機，不進 git，也不寫進測試、PR 或 log。測試一律用編的。
- 有歧義就回 `needs`（發話者名字、月日順序），那時一定沒有 `messages`，呼叫端要問到答案再讀一次。
- 看不懂的行全部在 `unknown`。日期行要「星期相符、前一行空白、後面接訊息」才算，
  像日期卻沒採用的會列在 `warnings`，匯入預覽要顯示出來。
- 真檔看到的電話紀錄是單獨的「未接來電」，前面沒有 ☎。
