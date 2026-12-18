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

- 上限取保守值：每輪翻 10 頁（原本就是）、一次啟動 300 頁。查名字與解密的請求另計。連續翻頁會不會被 LINE 限速沒有實測過。
- 補回來的舊訊息只進存檔，不提醒。`archive --follow` 會收到，順序是補到的先後，不是時間先後。
- 清單只放前 50 個聊天室，排在後面的補抓時會響，但提醒卡片下一次更新清單就會消失。
- 缺口只寫在 log 與 `state` 的 `missing`，TUI 還沒有顯示。
- 進度檔 `catchup.json` 有聊天室識別碼與名稱，做加密（D4）時要一起算進去。

## 官方帳號與社群（2026-12-18）

- 官方帳號看 `capableBuddy === true`，不確定就不給。登入後核對不上就改用 `getContactsV3` 的 `userType`（會多請求）。
- 社群跟一般聊天分開給，不混進 `chats`：舊網頁會把它當一般聊天，還會讓人送訊息。
- 網頁收到 `square-ready` 要重拿那個聊天室的第一頁。社群怎麼讀、為什麼這樣讀，寫在 `CLAUDE.md`。
- 登入後要核對：官方帳號（5 個官方、5 個真人、2 個群組）、社群所屬名稱抓不抓得到、讀取位置失效時 LINE 回哪個錯誤碼、
  順序與內容跟手機一致、自己發的訊息名字怎麼顯示。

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

- 讀寫只走 `archive.ts`。匯入的批次也是：讀只有 `readBatch()`、`readBatchHead()`、寫只有 `writeBatch()`，加密也接在這幾個地方。
- 編輯過的訊息：取最後一個解得開的版本，全部都解不開才取最後一筆；時間用第一筆。LINE 的編輯事件帶的是原本時間還是編輯時間，還沒用真資料確認。
- 搜尋與匯出在 `search.ts`。TUI 問 daemon 的 `search`，只有舊 daemon 或 daemon 沒開時才自己讀檔。
- `--since` 從第一則不早於它的那行起全給，不逐行比時間：編輯與補抓的訊息時間舊、寫得晚，逐行比會漏。
  代價是會重送收過的行，接的人自己處理重複，而且不能只用 `id`（會丟掉編輯）。
- 遠端入口（TCP）可以 `search`，不能 `archive`。
- 快取只用檔案大小判斷要不要重讀。外部把存檔改成一樣大的內容偵測不到，要重開 daemon。

## 匯入聊天記錄（2026-12-18）

- 為什麼這樣存、這樣比，寫在 `CLAUDE.md`。網頁的上傳在 `import-upload.ts`，格式在 README 的 socket 指令表。
- 上傳一次只收一個檔。網頁重新整理後不知道 `upload` 也沒關係：用同一個檔再 `importUploadStart` 就會接回去；換別的檔要先 `importUploadCancel`。
- 雜湊只核對整個檔（開始時給、收齊時核），每段不另外核；過期是 10 分鐘沒動靜，收齊之後預覽也算動靜。
- 網頁判斷能不能傳訊息：`mid` 是 `imported-` 開頭，或 `importedChats` 的 `readOnly`。daemon 自己也會擋。
- 遠端入口（TCP）只能用 `importedChats`，不能匯入、撤回、看匯入紀錄。
- 加密開著時，`imports/` 每一行（含第一行的人名、聊天室、檔名）各自加密，用途是 `import`。
  D4 開啟、關閉、換鑰匙時要逐行轉，`imports/removed/`（撤回的）也要；`scanSealed()` 已經會掃這兩個資料夾。
- 40 萬則約 4 秒，daemon 一次最多停約 1 秒；匯入時整個程式最高約 660 MB，之後那個聊天室的合併結果約 300 MB 會一直留在記憶體。
  加密開著時匯入約 9 秒；重開後第一次打開那個聊天室，daemon 會停約 4.6 秒（沒加密約 1.2 秒），之後就正常。
- 沒匯入過的聊天室走原本的路：LINE 給滿一頁就直接回，中間缺的（例如已收回的）不會從存檔補。
- 讀不了的批次在回應的 `missingImports`，TUI 還沒有顯示，網頁要接。
- 寧可多一則，不會少一則：寫法差太多、比不出來的會留下兩則。
- 還沒驗證：電腦版、群組、英日文的真檔，通話時間跟 LINE 給的秒數是否一致。

## 匯出與完整備份（2026-12-18）

- 用法、限制、socket 格式見 README；設計理由見 CLAUDE.md 的「匯入的訊息」。
- 已決定：撤回的批次放進備份並保留撤回狀態；只有要問密碼或 yes 時才要終端機；還原前這台要登入過同一個帳號。
- 網頁畫面與 gateway 轉送在 W6 做；手機遠端入口照規劃不開放匯出。

## 加密（2026-12-18）

- `vault-format.ts` 只管加解密，`vault-store.ts` 只管鑰匙放哪裡。選定的來源失敗就停住，不換來源、不產生新鑰匙。
- 交給外面保管的鑰匙一律是 32 bytes 的 base64 一行文字，鑰匙檔也是這個格式。
- systemd 系統服務的鑰匙檔，權限位元是 0440（用 ACL 只授權給服務的帳號），所以 `/run/credentials/` 底下允許群組可讀
  （那裡只有 root 能建東西）。其他位置不允許群組與其他人有權限，0400 也可以，環境變數指到哪裡都一樣。
- systemd 解不開時分不出是暫時的還是永久的（錯誤都一樣），一律當成「打不開」，只有憑證檔不見才算「沒有鑰匙」。
- 同一顆硬碟的判斷分三種：同一顆、確定不同（含記憶體檔）、查不出來。查不出來跟同一顆一樣要明確同意。
  Linux 用 `findmnt`＋`lsblk` 查到實體硬碟；macOS 不同的卷宗都算查不出來。
- 外部指令最多等 10 秒。真的向桌面保管處讀鑰匙不設期限，因為可能在等人解鎖。
- Windows 不支援鑰匙檔：查不出誰讀得到。
- 金鑰備份檔在 `vault-backup.ts`，指令在 `vault-cli.ts`。scrypt 只收這一版會寫出來的參數，以後調高時要連舊的值一起收，
  不然舊備份打不開。`vault.json` 走同一個 `checkWrapped()`。
- 匯入用新的 id 存鑰匙，不蓋掉也不刪保管處原有的。不用輸入密碼就拿得到鑰匙時不匯入。備份的 `vault` 只用來辨認，不拿來比對。
- 用開機密碼保管的那台可以匯入（忘記密碼時要靠它救回），但會換掉舊的開機密碼。畫面先說明，按 Enter 才繼續。
- 資料和 `vault.json` 只要出現不同的鑰匙編號就不匯入。`rotate` 做到一半時兩把都在，所以那時 `import-key` 會停住；先把 `rotate` 做完。
  換掉的編號記在 `retired`，舊備份拿來時才能說「這是換鑰匙之前的」。
- 改 `vault.json` 一律用 `withVaultLock()`，在鎖裡重讀再改。借 `node:sqlite` 的檔案鎖，程式中斷會自動放開。
  daemon 的 socket 不能當寫入鎖：匯出時 daemon 可以開著，而且 Unix 上清掉舊 socket 的那一刻有空檔。
- 產生的密碼只在輸出是終端機時才有，顯示前先確認。PowerShell 的 `Start-Transcript` 這類錄下畫面的工具偵測不到。
- 會改檔案的指令都占住 daemon 的 socket（`withoutDaemon()`）。
- D4 分三個 PR：一、讀寫與解鎖；二、開啟、關閉、狀態、清理與遷移；三、換鑰匙、換保管處、上鎖、重設（都已做）。
- `vault.json` 新欄位：`old`（換鑰匙還沒做完時舊的那把）、`retired`、`drop`（保管處裡等著刪的舊鑰匙）。沒用到這幾個指令的不會出現。
- `move` 不提供 `file`（鑰匙檔由外面給，enil 寫不了）。`rotate` 不提供 `file`：要先 `move` 走。
- `reset` 只改名、不建新鑰匙，之後由人執行 `enable`。規劃書寫的是「新鑰匙重新開始」，拆成兩步是為了重用 `enable` 的確認與備份流程。
- `lock` 只對 `passphrase` 有用；daemon 清掉鑰匙後 `exit(1)`，靠 systemd 重開。Windows 沒有服務管理員時它就停了。
- 匯入的批次也留明文備份（規劃第 2 節共用規則 0）。只比訊息行，撤回的到 removed/ 找。使用者真正刪掉一批時，它的備份要一起刪，等 #11 合併時接上。
- 中斷留下的暫存檔只認自己取的名字（`vault-migrate.ts` 的 `OWN_TMP`、`IMPORT_TMP`），完全相符才刪。
- 互斥：Unix 的舊 socket 要在 `sock.lock` 裡確認沒人聽才刪，不然兩個程式會各刪各的。
- 半行的明文看不懂，照規劃原樣留著，所以 `status` 可能一直顯示還有 1 筆明文。
- 重開機的判斷：Linux 用 `boot_id`，macOS 用 `kern.bootsessionuuid`，Windows 用登錄檔的 `BootId`。查不出來就不自動刪，只提醒。
- 舊版 TUI 的判斷：心跳有 `viewing` 卻沒有 `sealed: true`。
- 掃描時有檔案讀不了：沒有 `vault.json` 就只擋那一個檔的寫入（寫之前再看一次），其他照常；有 `vault.json` 就停住等。
- 執行中的鑰匙在 `vault.ts`，載入時先看 `vault.json`：忘了叫 `openVault()` 的程式會報錯，不會寫成明文。
  關著但有加密過的內容時一樣會去拿鑰匙，寫入用明文（關閉做到一半就是這個狀態）。
- 記憶體檔案只在 Linux 的 `/run/user/<uid>` 底下，確認是 tmpfs 且只有自己進得去才用。systemd 系統服務（250～255 的做法）通常沒有這個資料夾，`state.json` 只剩外殼，靠系統通知。
- daemon 等鑰匙最多擋住啟動 5 秒，之後邊等邊服務，10 秒到 5 分鐘重試一次。
- 同意「同一顆硬碟」存在 `vault.json` 的 `acceptSameDisk`，只對 `file` 有效。

## 換鑰匙、換保管方式、上鎖、重新開始（2026-12-18，#15）

- 加密第四份（D4）。`rotate` 新鑰匙用新 id、兩把並存到新備份匯出才刪舊的；`move` 同一把換保管處；`lock` 只對開機密碼有用，daemon 清鑰匙後結束；`reset` 只改名保留，之後由人 `enable`。
- 審查與 QA 抓到且已修的重點：
  - 殘行只看格式（`tornSeal`），最後沒換行的完整行照常換，否則續寫後新備份匯不回去。
  - reset 的進度存資料夾識別碼、相對的原名與新名和內容雜湊：副本、原名又有新檔、任一邊內容換過都停下重新確認；確認後先核對才清暫存檔。
  - 讀不到檔、不知道還有沒有資料靠舊鑰匙時一律當暫時讀不到，不准 reset、不丟舊鑰匙。
  - 「沒換、原樣留著」要算所有沒換到的行，包括截斷的密文（含新鑰匙編號的）與明文殘行。
  - 測試：CLI 被強制結束會在 POSIX 留 `sock.lock`，比對資料夾要用全名排除鎖檔。
- 只在 Windows 實測；systemd 自動重開、Linux／macOS 的上鎖沒有人實際操作過。

## 沒有桌面的 Linux（2026-12-18，D4L）

- #18 已合進 develop（7c3174d），Linux 的 enable 不再標「測試中」。
- `enable`、`move`、`import-key` 接受 `--store systemd`，先看 systemd 256 以上且 `/run/systemd/io.systemd.Credentials` 在；不夠就說明原因與替代做法並停住（`vault-cli.ts` 的 `systemdOrSay()`）。原本的「測試中」擋法（`notReady`）已拿掉。
- 250～255 用 `enil-system.service`（`User=`＋`LoadCredentialEncrypted`＋`RuntimeDirectory=enil`），鑰匙走 `--store file`。資料還在那個人的 `~/.local/state/enil`。
  `enable` 遇到 250～255 指定 systemd、或還沒有鑰匙檔就選 file 時，依序印出要 sudo 的步驟並停住（`systemServiceSteps()`），開啟成功後印剩下的；enil 不提權。
- 256 以上但加解密服務沒開時直接說服務沒開，不能拿假版本去呼叫 `recommend()`。互動選單依平台列（`choices()`），Windows／macOS 不出現 systemd。
- 系統服務的鑰匙由 systemd 在啟動前交付：交不進來時 daemon 沒有啟動（status 243/CREDENTIALS），看不到 locked；systemd 會照 `Restart=on-failure` 一直重試，所以救回要先 `disable --now`。`import-key` 不能匯入成 `file`，文件推薦改 `--store passphrase`（不是唯一可能，256 以上的機器也可以 systemd）。只裝過系統服務的要先裝 user 單元。
- 六步教學只給第一次 `enable`；`import-key`、`move` 指定 systemd 在 250～255 只提示 passphrase。開啟成功後的交付指令用實際的 `ENIL_KEY_FILE`，只有它就是教學暫存檔 `/dev/shm/enil-key` 才叫人刪。第 1 步用 noclobber，不覆寫還沒交付的鑰匙。自訂路徑在指令裡用 `shellArg()` 包成一個單引號參數（含空格、單引號都對），測試用真的 sh 解析後比對。已有設定的 enable 補轉不印第一次的教學（傳 `!old`）。`ENIL_KEY_FILE` 指到不存在的檔時在確認之前就報錯。
- `moveKey` 搬到 systemd 時，上次存好沒寫設定的同 id 憑證讀得出同一把就沿用，不會因為同名卡住。
- CI（只在 fork）：`.github/linux/` 的 `inside.sh` 是情境步驟，`container.sh`（docker 裡跑完整 systemd，重開機＝整個容器重啟）、`host.sh`（runner 本機）、`vm.sh`（UEFI＋swtpm 的雲端映像 VM，真的重開機與換 TPM）、`vault.exp` 替指令回答提問。
- 踩過的坑：docker 裡的 systemd 交不進 `/run/credentials`（255 是空的、252 權限不對），系統服務只能在主機或 VM 測；SeaBIOS 的 VM 看 TPM 是 partial，要 UEFI；systemd 256 起 linger 的 user manager 在 `loginctl` 算一個 manager 類 session；服務的 PATH 會被 `bash -l` 重設，模擬 systemd 沒準備好要換掉指令本身；qemu 結束會刪 pid 檔。
- 驗收腳本：VM 重開前後比對 `boot_id`；`loginctl` 列舉或查 Class 失敗直接失敗，只排除 manager、manager-early；249 job 印出版本並斷言「太舊」。
- 沒測到：Debian 12（252）的系統服務（容器不行，沒另開 VM）；「systemd 還沒準備好」是用換掉的指令模擬，沒有真的停掉 systemd 的服務。

## 網頁匯出金鑰備份（2026-12-18）

- `export-key` 多 `download: true`：daemon 在記憶體做好備份檔並解開驗證一次，回內容與一次性確認編號；網頁存好檔後送 `export-key-confirm`，這時才記 `backup`。產生時不記，避免網頁沒存成卻顯示有備份。
- 確認編號只放記憶體、10 分鐘、只能用一次；daemon 重開就沒了，要重新匯出。編號記著當時的鑰匙編號，換過鑰匙就不算。
- 合進 develop（#17，cbd3862）。審查與 QA 抓到且已修：確認時直接比對截止時間，不只靠計時器清掉（事件迴圈忙時計時器會晚到）；同一把鑰匙先後下載、回報順序顛倒時留較新的備份日期。
