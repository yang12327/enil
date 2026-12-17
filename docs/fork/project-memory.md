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

## 自動檢查（2026-12-18）

- `.github/` 跟 `docs/fork/` 一樣只屬於 fork。新增的 `*.test.ts` 會自動被跑到，不用改設定。
- 只放不碰 LINE 的測試。TUI 用 unix socket，Windows 不能編，所以只跑 macOS、Ubuntu。
- macOS 用 Intel 機器（`macos-26-intel`）：ARM 的排不到，兩次都被 GitHub 取消。所以 ARM 的 Mac 沒有檢查到。

## 離線補抓（2026-12-18）

- 上限取保守值：每分鐘 10 次請求（原本就是）、一次啟動 300 次。連續翻頁會不會被 LINE 限速沒有實測過。
- 補回來的舊訊息只進存檔，不提醒。`archive --follow` 會收到，順序是補到的先後，不是時間先後。
- 缺口只寫在 log 與 `state` 的 `missing`，TUI 還沒有顯示。
- 進度檔 `catchup.json` 有聊天室識別碼與名稱，做加密（D4）時要一起算進去。

## 讀官方 LINE txt（2026-12-18）

- 真的匯出檔只留在本機，不進 git，也不寫進測試、PR 或 log。測試一律用編的。
- 月日順序分不出來，或發話者名字一個都對不上，會回 `needs`，那時一定沒有 `messages`，呼叫端要問到答案再讀一次。
- 空格分隔版只有部分名字對不上時**不會**回 `needs`：那些行在 `unknown`，可能的名字在 `nameCandidates`。
  匯入時看到 `nameCandidates` 不是空的就要先問，不能直接匯入其餘的。
- 看不懂的行全部在 `unknown`。日期行要「星期相符、前一行空白、後面接訊息」才算；前面沒有訊息可以接時
  （例如第一個日期行）只要星期相符。像日期卻沒採用的、引號沒關就切開的，都列在 `warnings`，匯入預覽要顯示出來。
- 檔頭的 `direct` 只是字面上像什麼（群組可以取名「與神同行」），匯入時要拿 `raw` 跟聊天室核對。
- 真檔看到的電話紀錄是單獨的「未接來電」，前面沒有 ☎。

## 存檔（2026-12-18）

- 讀寫只走 `archive.ts` 的 `archiveLines()`、`appendArchive()`。之後的搜尋、匯入、加密都接在這裡。
- 編輯過的訊息：取最後一個解得開的版本，全部都解不開才取最後一筆；時間用第一筆。LINE 的編輯事件帶的是原本時間還是編輯時間，還沒用真資料確認。
- 搜尋與匯出在 `search.ts`。TUI 問 daemon 的 `search`，只有舊 daemon 或 daemon 沒開時才自己讀檔。
- `--since` 從第一則不早於它的那行起全給，不逐行比時間：編輯與補抓的訊息時間舊、寫得晚，逐行比會漏。
  代價是會重送收過的行，接的人自己處理重複，而且不能只用 `id`（會丟掉編輯）。
- 遠端入口（TCP）可以 `search`，不能 `archive`。
- 快取只用檔案大小判斷要不要重讀。外部把存檔改成一樣大的內容偵測不到，要重開 daemon。
- 既有問題，還沒修：往前翻頁時，同一時刻有多則訊息會漏或重複。排到匯入（D9 的「同一分鐘很多則時翻頁不卡住」）一起修。
