# enil — 給後續 session 的筆記

個人 LINE 帳號的 daemon 與 CLI。README 講「怎麼用」，這裡講**為什麼長這樣**，
以及踩過哪些坑 —— 這些從程式碼看不出來。

## 唯一的架構約束

**同一時間只能有一個 process 持有 LINE session。**

LINE 的 refresh token 是 rotate 的（JWT 標了 `rot:ROTATE`）：每次登入會換一把新的、
舊的立刻作廢。兩個 process 同時登入 → 互相洗掉憑證 → 使用者得重掃 QR。

daemon 因此存在，其餘全部是它的消費者（走 unix socket）。加新功能時的預設答案是
**在 daemon 加一個 cmd**，不是再寫一個會自己登入的程式。

`probe-e2ee.ts` 是唯一會自己登入的，所以它啟動前用 `daemonAlive()` 擋。

### 這條約束是跨機器的

範圍是**每個 LINE 帳號一個持有者**，不是每台機器一個。LINE 對次要裝置有數量上限，
在第二台機器掃 QR 登入會把第一台**踢掉** —— 之後第一台的 refresh 一直拿到
`INVALID_REQUEST reasonCode 3`，那不是憑證過期，是裝置被除名。

`daemonAlive()` 只查本機 socket，看不到別台。實際踩過：兩台筆電各自跑 enil，
其中一台整夜停在失效狀態。**同一個帳號同時只在一台機器上跑 enil。**

換機器就是重新掃 QR，這是協定給的，沒有繞路。好消息是被踢掉的那台現在會停在
`idle` 等人處理，而不是每五分鐘產一張沒人掃的 QR。

## linejs 的四個 bug（不要「修回去」）

用 `@evex/linejs` 3.4.2（2026-10-02 從 3.3.3 升上來，enil 用到的接口沒有改簽名）。以下是刻意繞過的，不是我們寫錯 —— 但 3.3.3 已經修掉其中兩個
（2026-09-09 對著 node_modules 查證），我們的繞法留著只是多一層保險，不是還在救火：

| 位置 | 問題 | 我們的作法 |
|---|---|---|
| `client/login.ts:68` | `loginWithQR` 從不看 storage，「快取 token」等於沒用 | `login.ts` 自己拿 refreshToken 換，換不到才掃 QR |
| `base/service/auth/mod.ts:21` | `tryRefreshToken()` 不存 rotate 後的新 refreshToken | 自己呼叫 `auth.refresh()` 並存回新的。**3.3.3 已修**（`mod.ts:31` 會 `storage.set`） |
| `base/e2ee/mod.ts:376` | `decryptKeyChain` 硬取金鑰清單 `[0]`，那是最舊的一把 | 挑「私鑰推導出的公鑰 == LINE 登記的公鑰」那把。**3.3.3 已修**（`mod.ts:479` 改成用 keyId 找） |
| `base/e2ee/mod.ts:1491` | `decryptByKeyMaterial` 只認「整份密文算一次 HMAC」，E2EE **影片**一律報 `HMAC verification failed` | `line.ts` 的 `acceptChunkedMac()`：驗不過再用分塊那套驗。3.4.2 仍未修 |

第四個的細節（2026-10-02 拿真實影片的密文離線比對出來的）：影片的驗證碼是
「密文每 131072 bytes 一塊各算 SHA-256，串起來再算 HMAC-SHA256」，金鑰推導與 AES-CTR
跟圖片完全一樣。所以症狀是「預覽圖解得開、原檔解不開」，看起來像金鑰錯，其實不是 ——
跳過驗證直接解就是完整的 mp4。只確認過影片；圖片、檔案、預覽圖都是整份算一次。
`sendFile` 送影片走的還是 linejs 的整份算法，官方 client 收不收沒驗過。

另外 linejs 沒有「下載 E2EE 預覽圖」的方法。預覽放在原檔 OID 後面加 `__ud-preview`、
同一把 keyMaterial 加密（從 `uploadMediaByE2EE` 看出來的），`download()` 把 OID 換掉
再交給 `downloadMediaByE2EE`。

第三個最致命：`[0]` 的公鑰跟 LINE 登記的對不上，**所有 E2EE 訊息都解不開**，而且
storage 裡的 keyId 標籤是對的、內容是錯的，光看檔案完全看不出來。

## 會安靜給錯答案的欄位

這幾個都不會崩，只會少或錯：

- **`lastMessages` 是暫態的**。`getMessageBoxes` 只在「這次同步有新東西」時才帶，
  拿它判斷「聊天室是不是空的」會濾掉 97%。用 `lastDeliveredMessageId`。
- **錨點會過期**。`getPreviousMessages` 取「錨點之前」，錨點只在 `chats()` 更新。
  剛送出的訊息會落在窗外 → 「我剛剛傳的不見了」。所以 `onMessage` 收到訊息就
  `#noteAnchor()` 往前推。
- **分頁的 `before` 包含錨點那則**，前置時要去重。
- **聊天室分頁不能寫死頁數**。實測 757 個聊天室，寫死 4 頁會少算未讀且完全無聲。
  現在抓到 `hasNext` 為 false，超過上限會 `console.warn`。
- **歷史只留約兩週**。實測 2026-09-03：最後活動在 08-27 的群組讀得到，08-17 的
  `getPreviousMessages` 回**空陣列**，`count` 開到 30 也一樣 0 則。不是錯誤，是
  LINE 對次要裝置的保留期，錨點還在但伺服器已經沒有那些訊息。輪詢不會延長它 ——
  要長期歷史只能自己存，見下面的 `archive.jsonl`。
- **`minChatId`/`maxChatId` 給空字串**會被當成真的範圍過濾、回 0 筆。要整個不給。
- **OpenChat 的訊息不能從 `fetchMyEvents` 拿**。它回的是 `NOTIFICATION_MESSAGE`，
  推播通知 —— 5 秒內連發會合併成最後一則，前面的就沒了，而且不報錯。實測三次，
  每次都漏中間那句；同一個聊天室的 `fetchSquareChatEvents` 裡三則都在。型別裡的
  `requiredToFetchChatEvents` 欄位就是在說這件事，我看過卻沒在意。現在通知流只拿來
  撿聊天室名字與發話者名字（聊天室事件流裡沒有 `senderDisplayName`）。
  第一次拉某個聊天室時沒有游標，伺服器會從歷史開頭給 —— 那些不能交出去，否則會
  重灌 archive、讓 watcher 重複通報。用每個聊天室的 `since` 與已交出 id 的集合擋兩道。
- **OpenChat 的歷史只能從舊往新翻**，要最新的就得從頭讀到尾。只有輪詢（`#squarePoll`）會讀，
  每個聊天室的最後 300 則留在記憶體，`squareHistory` 與 `squareRead` 都從那裡拿，不要另外去讀。
  一輪最多 20 頁，沒追到最新之前手上的是中段，不能當最近的訊息給出去。
  `syncToken` 失效時 LINE 回什麼**沒有用真帳號驗證過**，現在只認 `ILLEGAL_ARGUMENT`，
  而且只從頭讀一次，再被拒絕就留在原地重試。
- **OpenChat 的圖不能走 E2EE 分支**。square 訊息也有 `chunks`，所以
  `download()` 原本的分支順序會先進 `downloadMediaByE2EE`，而它在
  `base/obs/mod.ts:441` 明確擋掉非 `u`/`c` 開頭的 mid，直接丟 `Invalid mid`。
  square 要走 `obs.downloadMessageData({ isSquare: true })`，那條是通的。
  兩條的錯誤訊息都是 `Invalid mid`，只包其中一條加診斷會誤判成整條路不通 ——
  我就這樣繞了一輪，結論還下錯（以為要整個逆向 square 的 E2EE 媒體路徑）。

## 推送不可靠，所以要對帳（2026-10-02）

linejs 3.4.2 會自己重連一般的斷線（記成 `LegyPusherError`，4 秒後重試），但有兩種它看不出來：

- **卡死**：`connManager.ts` 的 sync 回錯誤後，後面的 TypeError 被 `catch (_e){return}` 吞掉，
  連線靠 ping 維持著，卻再也不送東西。只會留一筆 `[LEGY/PUSH] sync error:` log。
- **revision 只在記憶體**：daemon 重開後從 0 開始，停機期間的訊息不會補推。

所以 daemon 每次 resync（每分鐘）拿每個聊天室的 `lastDeliveredMessageId` 跟 `known`／`seen`（我們收過的）比，
伺服器的最後一則沒收過、而且超過 20 秒，就用 `history` 補抓。比的是編號，不只是時間：連續幾則可能只差幾秒。
要看 `latest()` 的全部，不是 state 的前 50 個。`known`
與 `seen` 啟動時從 `archive.jsonl` 讀，所以停機期間的也補得回來。補抓的走 `onIncoming(m, true)`
—— 不加未讀（resync 已經跟伺服器對齊過），但照樣存檔、推送、VIP 提醒。

缺口都由 `catchup.ts` 管，記在 `catchup.json`（只有 mid、訊息編號、時間與補不回來的聊天室名稱），
從新的往舊翻，翻到上次收到的那則為止。**缺口一定要存檔** —— 重開後新訊息先進存檔，光看存檔最後一則
就看不出中間還缺一段。要跟「開始收推送之前」的 `known` 比，推送一開始 `known` 就變了；所以先 `begin()` 存檔，記完缺口才清掉。
最後一則在 24 小時內的先走提醒那條（`toRing`，最近 10 則進 `onIncoming`），提醒過才輪到 `run()` 靜靜補 ——
反過來的話 `seen` 已經有了，VIP 就不響。靜靜補的不走 `onIncoming`：幾天前的訊息不該響。
兩條共用每輪 10 頁的額度；離線漏的不算進「連續兩輪都要補」。補回來的是原文，所以存過編輯版的（`edited`）不再寫。
第一次看到的聊天室只把最後一則當起點（`Last.start`），沒有存過，所以要靠編號停在它那裡，不能往前多看。
讀到空的不等於過期，要退避重試幾次才認定補不回來。連續翻頁會不會被 LINE 限速**沒有實測過**，所以頁間停一秒、
一次啟動最多 300 頁、失敗就拉長間隔。

判定推送死了要兩個條件同時成立：連續兩輪都要補，**而且**三分鐘沒收到任何推送。只看「有補」
會誤判：有些訊息可能本來就不走推送（系統訊息之類），那種每次都會補一則。重啟是 `process.exit(1)`
讓 systemd 拉起來 —— 同一個 process 裡再 `listen()` 不可靠：推送迴圈還活著時 `islisten` 會擋住，
卻又會換掉 stream，舊的 `for await` 就餓死了。

## 加密（vault.ts）

- 讀寫 `archive.jsonl`、`imports/`、`storage.json`、`catchup.json`、`state.enc` 一律走 `seal()`／`openText()`，不要自己開檔。
  沒開加密時原樣交回；該有鑰匙卻沒有就丟 `VaultError`。**不能接住它當成「沒有資料」** ——
  憑證讀不到會變成沒登入過而去產 QR，存檔讀不到會變成找不到。socket 的錯誤回應會帶 `code`（`vault-locked` 等）。
- daemon 沒有鑰匙時 socket 與 `state` 照開，但不登入、不寫檔，一直重試；拿到才 `restore()`。
  在那之前寫 `state.enc` 會把還沒讀的提醒蓋掉，所以有 `restored`。
- 個別幾行解不開不擋整份，行數放在回應的 `unreadable`，CLI 會講出來並 exit 1。
- 開著時 `state.json` 在 Linux 是指到記憶體檔案的捷徑；其他平台只剩外殼，畫彈窗的程式看不到內容，所以一定另外發系統通知。
- 開關與轉換在 `vault-migrate.ts`：寫 `.tmp` → 重新拿鑰匙讀回來逐行比對 → 換名，換名前原檔不動，看不懂的行一個位元組都不改。
  `disable` 要全部解回來才關；`enable` 沒轉成的留著明文，daemon 每次啟動（登入前）再補。
- 還沒讀的提醒要在 `on` 打開**之前**搬進 `state.enc`、關掉**之前**搬回 `state.json`：切換之後 daemon 一啟動就會蓋掉另一邊。
- 明文備份存檔與匯入的批次都有。匯入的比對只看訊息行（改對應只動第一行），撤回的到 `imports/removed/` 找同一批。
  判斷重開機用作業系統的開機編號，不用時間算 —— 對時會讓它看起來像重開過，備份就提早刪掉了。
- 解不開的行（別把鑰匙的、寫到一半的）不能算關好：`disable` 遇到就整個不動，讓人自己移走。提醒讀不到（不是不存在）也一樣。
- 開關加密的指令與 daemon 用同一個 socket 互斥（`paths.ts` 的 `listenAlone()`），daemon 占到之後才讀設定、憑證與提醒。
  補加密做完之前收到 `login` 只先記著，撤回、放回、刪掉批次則等它做完，最多 10 秒，超過就回「請稍後再試」且不再執行（送指令的可能早就放棄了）。
  補轉時重拿鑰匙最多等 15 秒，等不到就停下、照常登入，下次啟動再補。測試會把 10 秒以上的計時縮成 0.2 秒，要測這兩個上限得用環境變數給小一點的值。沒有 node:sqlite 的舊版 node 不上鎖，照原本的做法接手舊 socket。
- 真正刪掉一批時先刪它的明文備份、再刪正式檔：反過來的話中途失敗，這一批就列不出來，備份再也刪不掉。
  自動刪匯入的備份前，整份（含第一行）都要解得開；比內容時才略過第一行。
- 新增會存內容的檔案時，要加進 `vault-backup.ts` 的 `DATA_FILES`，不然開關加密會漏掉它。
- `rotate` 新鑰匙用新的 `id` 存（保管處同時要放兩把），舊的記在 `vault.json` 的 `old`，`openVault` 兩把都拿、`vaultsOf` 照每行的編號挑。
  順序：存新鑰匙 → 寫設定 → 逐檔改寫 → 從頭再看一次「還要靠舊鑰匙的行」→ 新備份匯出了 → 清記憶體裡舊 id 的檔 → 拿掉 `old`、記進 `drop` → 刪。
  「確定寫到一半」只看格式（`vault-format.ts` 的 `tornSeal`，經 `vault-backup.ts` 的 `sealedRows`），掃描、換鑰匙、匯入核對都用它，
  不一致的話換完的資料會在匯入新備份時被當成混了兩把。**最後沒換行不算殘缺**：斷電時剛好寫完一整行也是這樣，
  而 `appendArchive` 之後會先補換行再續寫，那行就到了中間，當殘行跳過的話新備份就匯不回去。看起來完整、舊鑰匙卻解不開的分不出來，擋住收尾。
  「有沒有加密過」（沒設定時不寫明文、不建新鑰匙、reset 准不准）用 `anySealed`，殘行也算；「還有幾筆要靠舊鑰匙」用 `stillNeeded`，有檔讀不了就不當零筆。
  舊鑰匙確定拿不到、又沒有資料要靠它時只用新的（`openVault`、`keyTrouble`）；暫時讀不到的一律等。
  存好新鑰匙、還沒寫設定就斷掉的話，保管處會多一把用不到的，不自動刪。做完後再跑一次就是再換一把，所以只差刪舊的時只刪。
- `move` 的 `id` 不變：記憶體檔案的名稱跟著它。保管處裡要刪的舊鑰匙一律先記進 `drop` 再刪，刪成一個拿掉一個；跟正在用的同一份絕不刪。
- `reset` 只改名（`原名.locked-日期`）。只有保管處說沒有、或要密碼（忘了）時才准，暫時讀不到的不准。
  確認時就定好每個檔的新名（相對資料夾）與內容雜湊，第一個改名前存進 `reset.json`，連同資料夾的識別碼；重跑只續這份、不重問，做完刪掉。
  對不上就重新確認：副本（識別碼不同，存絕對路徑的話會改到原資料夾）、新名已在而原名又有檔（服務寫回的新檔，不能再改名）、還沒改的換過內容。
  不能用「有 locked 檔」來判斷中斷過：那可能是以前做的。「還有沒有資料靠舊鑰匙」讀不到檔時是不知道，回 `locked`，不能當成可以 reset。
- daemon 的 `lock` 清掉鑰匙後 `exit(1)` 讓 systemd 重開：已經登入的連線和記憶體裡的內容沒辦法在同一個 process 裡乾淨地收回來。
  上鎖後（`closing`）一律拒絕新請求，`openVault` 也不再收（晚到的解鎖結果不留），lock 的回應寫完才結束。
- 沒有桌面的 Linux：systemd 256 以上用 `--store systemd`（daemon 自己跑 `systemd-creds decrypt --user`，不夠新就說明並停住，不改存別處）；
  250～255 由 `enil-system.service` 的 `LoadCredentialEncrypted` 交鑰匙檔（`--store file`）。docker 裡的 systemd 交不進 `/run/credentials`，要測系統服務得用 VM。
- `drop` 記著來源（`from`）：只有換鑰匙留下的，再跑 rotate 才只清理；刪不掉要先講，不能先印完成。

## 不是新訊息的推送

linejs 只把新訊息（`message`）和編輯（`message:edit`）包成事件，已讀、收回、表情要自己從
`client.on("event", op)` 認 `op.type`（字串）。param 的意思 linejs 核心沒有解釋，照的是它的
`example/_event/talk-class.ts`：`NOTIFIED_READ_MESSAGE`（聊天室、讀者、讀到哪則）、
`SEND_CHAT_CHECKED`（我在手機上讀了）、`DESTROY_MESSAGE`／`NOTIFIED_DESTROY_MESSAGE`
（聊天室、訊息）、`SEND_REACTION`／`NOTIFIED_SEND_REACTION`（訊息、`{chatMid, curr}` JSON、誰）。
自我聊天室裡實測過收回與表情；已讀要別人讀才看得到，沒實測過推送那條，history 的
`readCount` 有。

`history` 要帶 `withReadCount: true` 才有已讀數。表情在 `raw.reactions`，沒有
`predefinedReactionType` 的是自訂／付費回應，記成 `OTHER`。

## 匯入的訊息（2026-12-18）

官方 LINE 匯出的 txt 沒有訊息編號，時間只到分鐘。所以**存的時候全部存，看的時候才去掉重複**：
一批一個檔放 `imports/`，`import-merge.ts` 每次拿同一分鐘、同一個人、同樣內容的「次數」來比。
匯入時就把重複的丟掉會簡單很多，但撤回那一批時，別批重疊的訊息會跟著不見。

- 不寫進 `archive.jsonl`：別人在追蹤它，補抓也靠它判斷收到哪裡。匯入的不走 `onIncoming`，`known`／`seen` 都不能有它。
- 檔案第一行是說明（聊天室、誰是誰），後面只有時間、名字、內容。`from`、`id` 是讀的時候算的，所以改對應只換第一行。
- LINE 當下給、存檔沒有的訊息也要一起比（`ChatView.serve`），否則往前翻到交界處會出現兩則。但它重開就沒了，
  所以搜尋只看存檔和匯入的（`saved()`），跟聊天室裡看到的（`list()`）分開算，翻不翻頁結果都一樣。
  存檔是編輯前的、LINE 給的是編輯後的：編輯後的只在 `list()` 那份跟匯入的比，跟存檔那則共用一個名額。
- LINE 給的通話沒有秒數時，看不出是未接、無人接聽還是取消。一通最多抵掉一種結果，不然兩批不同的會一起不見。
- 手動指定的人換聊天室後要不要留，只看現在的成員。存檔裡以前的發話者只能拿來推薦，不能證明人還在。
- 壞掉的一批要略過並講出來，不能整個丟錯：別的聊天室不該跟著不能用。錯誤不附原文，`JSON.parse` 的錯誤會帶一段內容。
- 人手動指定的對應記在 `given`，空字串是「指定不要對」；沒有它的話，取消過的對應下次會自己接回去。
- 社群裡自己的代號是另一個，同名不能證明是自己，所以不自動對。
- 一個聊天室的合併結果留在記憶體，新訊息進來只重算那一分鐘。
- 完整備份（`export.ts`，用法見 README）還原時變成匯入的批次，不寫進 `archive.jsonl`，理由同上。存檔那部分的一批標 `restored`，
  由 `withRestored()` 放在存檔**前面**一起讀（同一則以存檔的為準），去重靠原始編號。翻頁時有還原資料的聊天室也要走 `historyPage`。
  備份前與還原前共用 `checkContent()`：備份得出來就要還原得了，所以有讀不了的就停下，大小上限也是同一個。
- 網頁傳來的檔（`import-upload.ts`）只放記憶體，不寫暫存檔：那是明文的對話。收齊後跟指令走同一個 `plan()`。
  不能拿 `sendData` 那條：它收完一定會傳給某個聊天室。
- 網頁要下載的匯出檔（`export-download.ts`）也只放記憶體。格式只在 `export.ts` 一份（`makeBackup()`），CLI 寫檔和網頁下載共用，
  網頁與 gateway 不另外做格式。後開始的匯出取代先開始的（號碼），備份一次只做一份、排隊在讀內容之前。測試要比對兩邊逐位元組相同時，用 `vault-format.ts` 的 `setRandomForTest()` 換掉亂數。

## 自動化的邊界

登入有兩種，只有一種可以自動做：

- **快取 token 續期**：不需要人 → 啟動時自動試
- **QR 登入**：需要有人拿手機在旁邊 → 只在收到 `login` 指令時才做

曾經把兩者當成同一件事的兩條分支（refresh 失敗就 fallback 到 QR），結果憑證失效後
daemon 整夜每五分鐘產一張沒人掃的 QR，還一直敲 LINE 伺服器。**判準不是實作路徑，
是需不需要人在場。**

## 已經試過、無效的路

- 把 `x-line-application` 偽裝成官方 Chrome extension（`CHROMEOS\t3.7.2\t…`）
  → `createQrCodeForSecure` **完全不回應**，連 QR 都產不出來。別再試。

## 驗證方式

CLI 全部可以直接驗，不要用猜的：

```bash
npx tsx cli.ts chats 5 | jq -r '.[].name'
npx tsx cli.ts read <mid> 5 | jq -r '.[]|"\(.fromName)：\(.text)"'
for t in *.test.ts; do npx tsx $t; done    # 不碰 LINE；daemon.test.ts 會啟動 daemon，但登入換成假的
```

**送訊息會真的送到真人手上**。要測送出請用使用者的自我聊天室
（`chats` 裡 mid == `state.me.mid` 那個），不要拿真人測試。

`process.exit()` 會截斷還沒排出去的 stdout —— CLI 用 `process.exitCode`，
大量輸出才不會吐出「看起來合法但少一截」的 JSON。

## 相關位置

- 一個 daemon 一個帳號，靠 `ENIL_STATE_DIR` 隔開（沒設就是 `$XDG_STATE_HOME/enil`）。
  `paths.ts` 只有這一個根，所有路徑都掛在它底下 —— 換掉它就等於換一個帳號。
  rotate 那條約束是**每帳號**的，所以兩個不同帳號同機各跑一個不衝突。
- Windows 的 socket 是 named pipe，不在狀態目錄裡，名稱由 `paths.ts` 的 `sockPaths()` 從資料夾的識別碼
  （磁碟序號＋檔案編號）算出來，不比對路徑字串：轉小寫會讓兩個不同的資料夾撞名（U+0130 與 i＋U+0307）。
  預設資料夾聽兩條，`enil-default` 給用戶端，識別碼那條用來擋第二個 daemon。
  Windows 上 rename 蓋掉「正被別人開著」的檔案會丟 `EPERM`，要換檔一律走 `replaceFile()`。
- 狀態、憑證與媒體快取：`~/.local/state/enil/`
  （`state.json` / `sock` / `media/` / `storage.json` / `archive.jsonl`）。
  `archive.jsonl` 是 `onIncoming` 落地的訊息存檔，一則一行、只增不刪、0600 ——
  伺服器只留兩週，這是唯一的長期歷史。重連可能重複寫同一則，編輯過的會再存一筆新版，
  讀的時候用 `id` 去重：取最後一個解得開的版本，全部都解不開才取最後一筆；時間用第一筆，
  訊息才不會換位置。daemon 讀寫它只走 `archive.ts`，整份留在記憶體，用檔案大小判斷要不要重讀。
  只有 daemon 該寫這個檔：別處改了而大小沒變，daemon 看不出來，要重開。
  `search.ts` 是搜尋與匯出，daemon 與「daemon 沒開時的 CLI」共用；TUI 也問 daemon 的 `search`，
  只有舊 daemon 或 daemon 沒開時才自己讀檔（`tui/src/archive.rs`，去重規則要跟 `archive.ts` 一致）。
  `--follow` 登記在 `followers`，不走 `subscribe`：它含 OpenChat，舊的訂閱者不該突然收到。
  它從加上這功能的那天開始累積，補不回過去。
  `history` 在伺服器給不滿時從這裡補更舊的（`archive.ts`，標 `archived: true`）。
  所以 `line.history` 遇到認不得的 `before`（archive 或匯入來的）要回空陣列，不能退回最新錨點 ——
  那會把最新一頁當成「更舊的」再給一次。
  憑證本來在 CWD 的
  `./storage.json`，換個目錄啟動就會重掃 QR 並 rotate 掉舊憑證，所以搬進來了；
  `paths.ts` 的 `prepareStorage()` 負責搬家。
- 建立在 enil 之上的應用（監看聊天室、自動通報之類）放在別的 repo，不在這裡。
  enil 是逆向的 LINE 客戶端，介面只有兩個：讀存檔用 `cli.ts search`／`archive`
  （持續收用 `--follow`），要送訊息時呼叫 `cli.ts send`。不要直接讀檔。
- systemd unit：`enil.service`，裡面的 `@REPO@` 是佔位符（安裝時 `sed` 換成 `$PWD`）。
  不要改回寫死路徑 —— repo 放哪都該能跑，WorkingDirectory 只是為了找 `daemon.ts`
  與 `node_modules`，憑證與狀態都不看 CWD。
- omarchy 外掛：獨立 repo [omarchy-line](https://github.com/Unayung/omarchy-line)，
  安裝後就在 `~/.config/omarchy/plugins/io.github.unayung.line/`（那個目錄本身是 git repo）
- agent 用的說明：`SKILL.md`，同一份也放在 `~/.claude/skills/line/`
