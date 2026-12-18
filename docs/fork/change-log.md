# fork 改動紀錄

新的放上面。

## 2026-12-18　沒有桌面的 Linux

- 審查與 QA 後合進 develop（#18，7c3174d）。Linux 的 enable 不再標「測試中」。
- 程式 commit 可送回主倉庫（`.github/` 底下的不送）。`vault-cli.ts` 的 `enable`、`move`、`import-key` 接受 `--store systemd`；新增 `enil-system.service`；README 加完整步驟（含 linger）。
- 有桌面、Windows、macOS、沒開加密的人沒有變化；原本 `--store systemd` 一律停住，現在 systemd 夠新才放行，不夠一樣停住並說明。
- 驗證：GitHub Actions 上的 Ubuntu 26.04／24.04／22.04、Debian 13 容器、沒有 systemd 的容器，以及有模擬 TPM 的 VM（真的重開機、換 TPM 後用備份救回）。沒有登入 LINE，資料都是假的。
- 審查後修正：250～255 依序印出 sudo 步驟並停住；保留真實 systemd 版本；選單依平台列；系統服務補 RuntimeDirectory 與 TPM 說明；README 分開兩條路的救回步驟；驗收腳本比對 boot_id、loginctl 失敗直接失敗、249 斷言訊息；系統服務換 TPM 後的救回也在 VM 跑過。
- 第二輪複審後修正：自訂鑰匙檔路徑含空格或單引號時，交付指令仍是一個參數；已有設定的補轉不印第一次的教學。
- 複審後修正：交付指令用實際的鑰匙檔、只有教學暫存檔才叫人刪，第 1 步不覆寫；六步只給第一次 enable，import-key／move 只提示 passphrase；不存在的 ENIL_KEY_FILE 在確認前報錯；文件改成 daemon 沒啟動、systemd 會一直重試，先 disable --now。

## 2026-12-18　網頁匯出金鑰備份

- 審查與 QA 後合進 develop（#17，cbd3862）：確認時直接比對截止時間；回報順序顛倒時留較新的備份日期。
- 程式 commit 可送回主倉庫。daemon 的 `export-key` 多 `download: true`（回內容與確認編號），新請求 `export-key-confirm`；兩者都只能在這台電腦用。原本寫檔的用法不變。

## 2026-12-18　換鑰匙、換保管方式、上鎖、重新開始

- 程式 commit 可送回主倉庫。`vault-cli.ts` 多 `rotate`、`move --store`、`lock`、`reset`；daemon 多 `lock`（遠端不能用）。
- 沒開加密、只用 enable／disable 的人沒有變化。`vault.json` 多三個可省略的欄位：`old`、`retired`、`drop`。
- `reset` 把資料檔（含沒轉完的明文憑證、批次）與 `vault.json` 改名保留，之後由人執行 `enable`；`lock` 讓 daemon 清掉鑰匙後結束，由 systemd 重開，Windows 直接執行的要手動再開。
- 審查後修正：殘行只看格式，最後沒換行的完整行照常換，續寫後新備份匯得回去；reset 中斷後只續同一資料夾、內容沒變的確認清單，確認後先核對才動檔，讀不到檔時不准 reset；原樣留著的筆數算所有沒換到的行（含截斷的密文與明文殘行）；只少舊鑰匙時照樣做得完；上鎖清新舊兩份、之後不收請求；刪舊鑰匙失敗先講。
- 審查與 Windows QA 後合進 develop（11c553b）。驗證：Windows 11、Node 24 的自動測試，換鑰匙每一步（32 步）都強制結束過再重跑，換保管方式與重新開始也中斷過；三個平台的 CI。沒有登入 LINE，沒有碰真的保管處。

## 2026-12-18　匯出聊天記錄與完整備份

- feat 與 test commit 可送回主倉庫。新增 `export.ts`、`export-cli.ts` 與測試；CLI 的 `export`、`backup`、`restore`，daemon 的 `exportTxt`、`exportBackup`、`importBackup`。
- 還原的放進 `imports/`，可以預覽、撤回；`archive.jsonl` 不動。沒用這些指令的人，存檔、搜尋、匯入照舊。
- 修正測試：daemon 測試裡「傳的時候不寫檔」在 Windows 上偶爾不過，原因是登入後 daemon 背景寫的檔，不是上傳寫了檔。
- 驗證：Windows 11、Node 24，用編造的對話與暫存的狀態目錄。沒有登入 LINE。

## 2026-12-18　網頁傳檔匯入

- feat 與 fix commit 可送回主倉庫。新增 `import-upload.ts` 與測試，daemon 的 `importUploadStart`、`importUploadChunk`、`importUploadCancel`；`importPreview`、`importRun` 可以用 `upload` 取代 `path`。
- 修正：daemon 收到很長的中文請求時，一個字被切在兩段之間會變成亂碼。
- 驗證：Windows 11、Node 24，用假的 LINE 連線和編造的對話，含 40 萬則從上傳到匯入。沒有登入 LINE。

## 2026-12-18　開啟、關閉加密，轉換既有的檔案

- 程式 commit：`12c6a2d` 與後面的 fix、test（可送回主倉庫）。新增 `vault-migrate.ts`、`vault-migrate.test.ts`，指令多了 `status`、`enable`、`disable`、`clean`。
- 沒開加密的人沒有變化。`vault.json` 多兩個可省略的欄位：`acceptSameDisk`、`plainBoot`。socket 多 `export-key`，TUI 的心跳多 `sealed`。
- 審查後修正：提醒讀不到不當成空的；還有解不開的內容就不關；重跑 enable 時在本機匯出鑰匙；中斷留下的暫存檔與明文 state.json 會列出並清掉；指令與 daemon 互斥，daemon 占到 socket 才讀檔，補加密完才登入；匯入的批次也留明文備份。複審後：刪批次先刪備份、補加密時延後批次的移動與刪除、第一行解不開不刪備份、關閉做到一半照實說、舊版 node 照舊能接手舊 socket。第三輪：關閉的最後幾步失敗也照實說；補轉期間的批次指令最多等 10 秒，重拿鑰匙最多 15 秒。
- 驗證：三個平台的自動測試，開啟與關閉的每一步都強制結束過一次；五萬則在 Windows 約 2 秒；Windows 終端機用開機密碼走過整套；舊版實際讀過關閉後的資料。沒有登入 LINE，沒有測真的斷電與重開機。
## 2026-12-18　匯入聊天記錄

- feat commit 可送回主倉庫。新增 `imports.ts`、`import-merge.ts` 與測試；CLI 的 `import` 系列指令，daemon 的 `importPreview` 等八個指令。
- 匯入的存在 `imports/`，`archive.jsonl` 的內容與格式沒有改。`search`、`history`、`squareRead` 會包含匯入的，標 `imported`。
- 修正：往前翻頁時，同一時刻有多則訊息會漏或重複；起點找不到時改回錯誤，不再當成翻到底。
- 審查後修正：翻頁不影響搜尋結果、收回與通話分開算、換聊天室只留現在成員的手動對應、預覽不抓大頭貼、壞掉的一批不影響其他聊天室。
- 接上加密：開著時 `imports/` 逐行加密，拿不到鑰匙時匯入相關指令先說原因。沒開時格式不變。既有的檔案還不會跟著開關轉換。
- 驗證：Windows 11、Node 24，用假的 LINE 連線和編造的對話，含 40 萬則與匯入途中強制結束。沒有登入 LINE。

## 2026-12-18　加密接上 daemon（第一步：能讀寫、能解鎖）

- 程式 commit：`bb08f79`、`a67eb1f`，審查後修正 `f201b11`、`e030643`（可送回主倉庫）。新增 `vault.ts`、`state-file.ts`、`prompt.ts`、`vault.test.ts` 與 `unlock` 指令。
- 還沒有開啟與關閉的指令，所以日常使用看不到變化。唯一的差別是 `state.json` 改成只有自己讀得到（0600）。
- `state` 的回應多 `vault`，錯誤回應在沒有鑰匙時多 `code`，搜尋與匯出有解不開的行時多 `unreadable`。
- 驗證：三個平台的自動測試（真的啟動 daemon，登入與保管處是假的）；Windows 終端機實際輸入密碼解鎖。沒有登入 LINE。

## 2026-12-18　官方帳號標記、社群聊天室

- feat 與 fix commit 都可送回主倉庫。
- `chats`、`contacts` 多 `official`；`state` 的回應多 `features`（不寫進 `state.json`）。
- 新指令 `squareChats`、`squareRead`，新事件 `square-message`、`square-ready`；既有 `squares`、`squareHistory` 的格式沒有改。
- 修正：社群事件很多時，`squareHistory` 拿不到最新的。改從輪詢留在記憶體的最近 300 則拿，不再另外請求；還沒讀完時回錯誤。
- 社群的圖片改在背景抓：先存檔、通知，抓好再寫一行補 `mediaPath`。
- 驗證：Windows 11、Node 24，用假的 LINE 連線。沒有登入 LINE，真帳號核對還沒做。

## 2026-12-18　金鑰備份檔

- 程式 commit：`a61780b`，審查後修正 `edda0bf`（可送回主倉庫）。新增 `vault-backup.ts`、`vault-cli.ts`（`export-key`、`import-key`）與測試，還沒接上 daemon。
- 密碼多擋常見、同一個字、連號的；用密碼包住的鑰匙，計算前先檢查格式與參數。
- `export-key`、`import-key` 要 Node 22.13 以上：上鎖時才載入 `node:sqlite`（只借檔案鎖），其他功能不受影響。
- 驗證：自動測試在三個平台跑；Windows 的終端機實際操作過匯出、匯入、取消、產生密碼，並匯入到真的認證管理員。

## 2026-12-18　長時間離線後的補抓

- 新增 `catchup.ts` 與測試，`daemon.ts`、`line.ts` 接上（可送回主倉庫）。`state.json` 多一個 `missing`，其他格式沒有改。
- 原本只看最近 24 小時有動靜的聊天室，每個只補 10 則；現在停幾天都補到上次收到的那則為止。
- 審查後修正：登入後馬上斷電、存檔寫失敗、同一時間的訊息、暫時讀不到、一直失敗的聊天室、補抓途中的編輯、
  剛到的訊息不提醒、第 51 名以後的聊天室（含未讀數）、第一次使用前就有的訊息、清單很慢時對帳重疊。新增 `daemon.test.ts`：真的啟動 daemon，登入換成假的。
- 驗證：Windows 11、Node 24，用假的 LINE 連線，新舊 daemon 各跑一次比對。沒有登入 LINE。

## 2026-12-18　自動檢查

- 新增 `.github/workflows/test.yml`（fork 專用，不送回主倉庫）：每次推送在 Windows、macOS、Ubuntu 跑全部 `*.test.ts`，
  另在 macOS、Ubuntu 跑 TUI 的 `cargo test`。不登入 LINE，不需要 secret。
- `paths.test.ts` 占住檔案的等待改用 .NET 的 `Thread.Sleep`：`Start-Sleep` 第一次載入太慢，Windows 會偶爾不過。

## 2026-12-18　加密核心與鑰匙來源

- 程式 commit：`b468e89`、`08d324e`、`db40559`（可送回主倉庫）。新增 `vault-format.ts`、`vault-store.ts` 與測試，還沒接上 daemon，使用者看不到變化。
- 新增選用套件 `@napi-rs/keyring` 2.1.2（MIT），用到才載入，沒裝也不影響其他功能。
- 驗證：Windows、macOS 的系統保管處；Ubuntu 26.04／24.04／22.04、Debian 13／12 容器、沒有 systemd 的容器。
  TPM、真的重開機、macOS 升級 node 之後都沒有測過。

## 2026-12-18　search、archive 指令，TUI 搜尋改問 daemon

- 程式 commit：`218888d`（daemon 與 CLI）、`f023d6e`、`874dfb2`（TUI），審查後修正
  `a48484f`（daemon 與 CLI）、`1b68b5e`（TUI），都可送回主倉庫。
- 既有指令的參數與回傳格式沒有改。
- 驗證：daemon 與 CLI 在 Windows 11、Node 24 用假的 LINE 連線與假資料跑過。TUI 在 GitHub Actions 的
  Ubuntu 編譯、跑測試，並用 tmux 接假資料實際操作過。macOS 沒有實際操作過。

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
