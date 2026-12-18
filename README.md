# enil

用個人 LINE 帳號的程式化介面：CLI、終端機 TUI 與 omarchy bar 外掛，共用一個常駐 daemon。

不是 LINE Messaging API（那是 Bot 帳號）。這裡走的是
[`@evex/linejs`](https://jsr.io/@evex/linejs) 逆向出來的個人帳號協定，能讀自己的
歷史訊息、E2EE 對話、送檔案，以你自己的身分。

## 用之前要知道

- **這不是官方支援的用法。** 協定是逆向來的，LINE 隨時可以改掉它，也可以因此限制或
  停用你的帳號。會不會發生沒有人能保證，用的人自己承擔。
- **它以「次要裝置」登入**，手機仍是主裝置。LINE 對次要裝置有數量上限：同一個帳號
  在第二台機器登入 enil，第一台會被踢掉。會不會影響你原本在用的電腦版或平板版 LINE，
  沒有驗證過。
- **訊息與金鑰都存在本機，預設沒有加密。** daemon 收到的每則訊息明文寫進
  `archive.jsonl`（匯入的在 `imports/`），E2EE 私鑰在 `storage.json`，都只靠檔案權限（0600）保護。
  拿得到你家目錄的人就讀得到。可以[開啟加密](#加密)。
- **訊息會真的送到真人手上**，無法從程式端收回。`broadcast` 更是一次打擾一整份名單。

## 架構

```
daemon.ts          唯一持有 LINE session
  ├─ state.json    唯讀快照（登入狀態、聊天室、未讀）
  └─ unix socket   一行一個 JSON 請求／回應，另有新訊息推送
       ├── cli.ts    一次性指令，輸出 JSON
       ├── tui/      終端機 TUI（Rust，不碰 LINE 協定）
       └── 外掛      bar 上的未讀數，點一下開 TUI（獨立 repo，只讀 state.json）
```

為什麼一定要 daemon，而不是每個指令自己登入：

1. **refresh token 會 rotate**。兩個 process 同時登入會互相洗掉憑證，最後得重掃 QR。
   這條是**跨機器**的 —— 在另一台機器登入會把這台踢掉，所以同一個帳號同時只在
   一台機器上跑 enil。
2. **收訊息靠 `listen()` 常駐連線**，一次性指令拿不到「剛剛進來的訊息」。

協定知識全部收在 `line.ts`，其餘都是它的消費者。

## 需要什麼

| 東西 | 版本 | 用途 |
|---|---|---|
| Node.js | 要有內建 `fetch`（18 起）。實際只在 24 與 26 上跑過。加密要 22.13 以上 | daemon 與 CLI |
| npm | 任何版本。12 以上靠 repo 裡的 `.npmrc` 才裝得起來，別刪它 | 安裝依賴 |
| Rust | 1.85 以上（edition 2024） | 只有 TUI 需要 |
| `qrencode` | — | 只有不在終端機前登入時需要（把 QR 寫成 PNG） |

daemon 與 CLI 在 Linux 與 macOS 都跑過。TUI 只在 Linux 上測過（macOS 理論上能編，
開附件會改用 `open`）。omarchy 外掛只有 omarchy 能用。

Windows 上 daemon 與 CLI 能跑，安裝與差異見[下面](#windows)；TUI 走 unix socket，不支援 Windows。

## 安裝

**enil 自己就是完整的**，不需要 omarchy、不需要任何圖形介面。

```bash
npm install
npm run daemon          # 第一次會在終端機直接畫出 QR，用手機 LINE 掃
```

掃完會顯示一組 PIN，在手機上輸入即可。之後啟動走快取 token，不用再掃。

開機自動啟動（Linux／systemd）。`enil.service` 裡的 `@REPO@` 是佔位符，
下面這行會換成當下的 repo 路徑 —— 所以 repo 放哪都行，在根目錄跑就對了：

```bash
mkdir -p ~/.config/systemd/user
sed "s|@REPO@|$PWD|" enil.service > ~/.config/systemd/user/enil.service
systemctl --user daemon-reload
systemctl --user enable --now enil
```

沒有桌面、沒有人登入的機器（伺服器、NAS）要另外開 linger，不然登出後 daemon 就停了，見「加密」裡的「沒有桌面的 Linux」。

macOS 用 `launchd/` 裡的 plist，安裝指令寫在那個檔案開頭。

TUI 要另外編（見 [`tui/README.md`](tui/README.md)）：

```bash
cd tui && cargo build --release
ln -sf "$PWD/target/release/enil" ~/.local/bin/enil
```

### Windows

不需要 WSL。裝好 Node.js 後，在 repo 目錄開 PowerShell：

```powershell
npm install
npm run daemon          # 這個視窗留著，會印出監聽的位置，例如 👂 \\.\pipe\enil-default
```

另開一個視窗：

```powershell
npm run line state      # idle＝還沒登入
npm run line login      # QR 會畫在 daemon 那個視窗，用手機 LINE 掃，再輸入 PIN
```

停掉就在 daemon 的視窗按 `Ctrl-C`。PowerShell 說「無法執行指令碼」的話，把 `npm` 換成 `npm.cmd`。

跟 Linux／macOS 不一樣的地方：

- **走 named pipe，不是 `sock` 檔**。協定一樣（一行 JSON 進、一行 JSON 出，也能 `subscribe`）。
  名稱由狀態目錄決定：

  | 狀態目錄 | pipe |
  |---|---|
  | 預設（你的使用者資料夾底下的 `.local\state\enil`） | `\\.\pipe\enil-default` |
  | 其他 | `\\.\pipe\enil-<資料夾的識別碼>` |

  看的是實際的資料夾，不是路徑怎麼寫：大小寫、斜線、連結不同都算同一個。資料夾刪掉重建或搬到別的磁碟，
  識別碼會變，以 daemon 啟動時印的為準。預設資料夾也會同時聽自己識別碼的那條，所以同一個資料夾
  不管誰來開、環境變數怎麼設，都只開得起一個 daemon。

- **多帳號**：每個帳號一個 `ENIL_STATE_DIR`，pipe 名稱自然不同，可以同時跑。CLI 要設成同一個值才會連到
  那個帳號：

  ```powershell
  $env:ENIL_STATE_DIR = "$HOME\.local\state\enil-b"; npm run daemon
  ```

- **外部用戶端**（gateway 之類）：預設帳號連 `\\.\pipe\enil-default`；其他帳號把 daemon 啟動時印的那條
  pipe 填給用戶端。以 enil-web 的 gateway 為例，是環境變數
  `$env:ENIL_DAEMON_IPC = "\\.\pipe\enil-…"`。那是用戶端的設定，daemon 不看它。
- **檔案權限**：Windows 沒有 0600，憑證與訊息靠使用者資料夾本身的權限保護。`ENIL_STATE_DIR` 不要指到
  別人也讀得到的地方（例如 `D:\` 底下的一般資料夾）。pipe 只有你自己與系統管理員能下指令。
- **同一台電腦的兩個 Windows 使用者**：pipe 名稱是整台共用的，兩人都用預設目錄會撞名，後開的會說
  「已經有一個 daemon 在跑了」。其中一人設 `ENIL_STATE_DIR` 即可。
- **沒有人幫忙重開**：推送失效時 daemon 會結束自己，等 systemd 重開（見「漏訊息與斷線」）。Windows 沒有
  附服務設定，要自動重開就用迴圈跑：

  ```powershell
  while ($true) { npm run daemon; Start-Sleep 5 }
  ```

- **沒有 VIP 的系統通知**。提醒照樣寫進 `state.json`。
- `qrencode`、`ffmpeg`／`ffprobe`、ImageMagick（`magick`）都是選用，在 `PATH` 裡找得到就會用。沒裝只少功能：
  背景執行時沒有 QR 的 PNG（`state.json` 仍有登入網址）；送出的影片沒有正確長度，圖片與影片沒有縮小的預覽。
- 用 PowerShell 接 CLI 的 JSON，中文變亂碼時先設 `[Console]::OutputEncoding = [Text.Encoding]::UTF8`，
  並用 `npm run --silent line …` 去掉 npm 自己印的那幾行。

### 登入

**QR 只在有人要求時才產生。** daemon 啟動只會試快取憑證；沒有可用憑證就停在
`idle`，等你開 `enil`（TUI，會顯示登入畫面）或跑 `npm run line login`。

這是刻意的：QR 需要有人拿手機在旁邊，自動產生只會在無人時留下一張沒人掃的憑證，
並持續敲 LINE 的伺服器。

QR 的顯示方式依 daemon 怎麼啟動而定：

| 環境 | 行為 |
|---|---|
| 終端機（TTY） | 直接把 QR 畫在終端機上 |
| systemd／pipe（非 TTY） | 寫成 PNG，路徑印在 log 也放進 `state.json` |
| 非 TTY 且沒有 `qrencode` | 不產 PNG；log 與 `state.json` 只給登入網址與原因 |

所以 daemon 在背景跑時也能完成登入 —— `enil` 的登入畫面就是把 `state.json` 裡
那張 PNG 畫出來，再顯示要在手機上輸入的 PIN。

## 三種介面

| 介面 | 用途 |
|---|---|
| `npm run line …` | 一次性指令，輸出 JSON。人在終端機用、agent 也用同一套 |
| [`tui/`](tui/) | 終端機 TUI（Rust + ratatui）：看訊息、回覆、開附件、搜尋、登入 |
| omarchy 外掛 | bar 上的未讀數，點一下開 TUI |

前兩個是 daemon 的消費者，走同一個 socket；外掛只讀 `state.json`。
**同時只能有一個 session 持有者** —— 會自己登入的東西（例如 `probe-e2ee.ts`）
在 daemon 執行時會拒絕啟動。

## 用法

```bash
npm run line chats 50 Alice            # 找聊天室，第二個參數篩名稱
npm run line read <mid> 20             # 讀訊息（E2EE 已解密、圖片縮圖已下載）
npm run line read <mid> 20 --read      # 順便標成已讀
npm run line download <msgId> --full   # 下載媒體原檔，回傳本機路徑
npm run line send <mid> "訊息"
npm run line sendfile <mid> ~/a.png
npm run line search 開會 筆電           # 搜尋存檔（每個詞都要有，新到舊）
npx tsx cli.ts archive --follow        # 存檔一行一則輸出；--follow 持續輸出新訊息
npx tsx cli.ts import 聊天.txt         # 匯入官方 LINE 匯出的聊天記錄，先預覽，加 --yes 才匯入
npm run line squares                   # 加入的 OpenChat（不在 chats 裡）
npm run line sread <squareChatMid> 20  # 讀某個 OpenChat
npm run line squarechats               # 社群裡的聊天室，squareChatMid 從這裡看
npm run line squareread <squareChatMid> 20 [before]  # 同上但以存檔為主，可以往前翻
```

`read` 回傳的每則訊息除了文字，還有圖片與影片的縮圖路徑、FLEX 版面的文字與連結、
檔名、發話者大頭貼等欄位，完整清單在 [`SKILL.md`](SKILL.md)。`download` 需要那則
訊息在 daemon 快取裡，也就是要先 `read` 過該聊天室。

`SKILL.md` 同時是給 agent 用的說明（放到 `~/.claude/skills/line/` 即可）。
設 `ENIL_READONLY=1` 時，CLI 會拒絕一切別人看得到的動作（送出、群發、標已讀、QR 登入），
exit 3。交給 agent 做只需要讀的事時用。它只管 CLI，daemon 的 socket 不受限。

LINE 伺服器對次要裝置只保留約兩週的歷史。daemon 會把收到的每則訊息
存下來，那是唯一的長期紀錄，從開始跑的那天算起。用 `search` 找、用 `archive` 整份輸出，
沒登入、daemon 沒開也能用。

更早的可以從官方 LINE 匯出 txt 再匯入（手機：聊天室 → 設定 → 傳送聊天記錄；電腦版只會存當下顯示出來的訊息）：

```bash
npx tsx cli.ts import 聊天.txt                      # 預覽：對到哪個聊天室、幾則、幾則已經有了，不寫任何東西
npx tsx cli.ts import 聊天.txt --me 我的名字 --yes   # 匯入。群組一定要說哪個名字是你
npx tsx cli.ts imports                              # 匯入紀錄
npx tsx cli.ts import-remove <id>                   # 整批撤回；import-restore 放回來，import-delete 刪掉已撤回的
npx tsx cli.ts import-edit <id> --person 舊名=<mid> # 改對到哪個聊天室、誰是誰，不用重新匯入；一樣先預覽，加 --yes 才改
```

- 聊天室的名字完全相同、只有一個，而且檔案裡至少一個人對得上，才會自動選好；其他的要用 `--chat` 指定。
- 重複匯入、檔案互相重疊、daemon 之後又收到同一則，都只會看到一則。兩份檔案的寫法差太多、比不出來時會留下兩則。
- 匯入的另外存在 `imports/`，`archive.jsonl` 不動；不提醒、不算未讀。時間只到分鐘，沒有照片原檔、已讀數和表情。
- 已經退出的群組用 `--separate` 另外放，只能看，不能傳訊息。
- `import-edit` 改到另一個 LINE 聊天室時，手動指定的人不是現在成員的會列出來確認；改成另外放時不檢查。
  社群裡會保留以前的手動指定；一般群組後來用 `--me` 選了自己，會蓋掉那個名字以前的指定。
- daemon 要開著而且已經登入，匯入時要跟 LINE 核對聊天室和成員。支援中、英、日文的檔案，最大 200 MB。
- 時間照這台電腦的時區讀，差幾個整數小時可以用 `--shift-hours` 調整，不支援差半小時的時區。
- TUI 在 daemon 開著時搜得到匯入的；daemon 沒開時它自己讀存檔，搜不到匯入的（CLI 的 `search` 可以）。

要拿到別處看，或換一台電腦，可以匯出或做完整備份（daemon 要開著，只能在這台電腦做，手機的遠端入口不行）：

```bash
npx tsx cli.ts export <mid> 小明.txt            # 一個聊天室匯出成官方格式的 txt
npx tsx cli.ts export --all ~/LINE匯出           # 全部：一個聊天室一個檔，放進一個空的資料夾
npx tsx cli.ts backup --all ~/LINE.enilbackup    # 完整備份，會問密碼（兩次）；只備份一個聊天室就給 mid
npx tsx cli.ts restore ~/LINE.enilbackup         # 預覽會還原多少；加 --yes 才還原
```

- txt 沒有加密，也沒有訊息編號：給人看、給別的程式讀，再匯入只能比分鐘與內容。txt 和沒密碼的備份都是明文，要自己收好或用完刪掉。
- txt 匯出時存檔有幾行解不開或壞了，照樣匯出其他的，但會講出來並 exit 1。這幾行看不出是哪個聊天室的，算的是整份存檔。
- 完整備份有存檔的原始資料（編輯前後的版本都在）、每一批匯入（含撤回的）與它的對應結果，檔尾有總則數與檢查碼。
  有密碼時，除了「這是哪一版的備份、怎麼解開」，帳號、聊天室和內容全部加密。
  不含登入憑證、E2EE 私鑰、加密鑰匙、照片影片的原檔。密碼至少 12 個字，忘了就打不開；不設密碼要用 `--no-password` 並再確認一次（加 `--yes` 就不問）。
- 存檔有解不開或壞掉的行、有讀不了的匯入批次時，完整備份會停下來，講是哪幾批、幾行，不會做出缺東西的備份。
- 一份備份最大 400 MB，寫的時候就檢查，寫得出來就還原得了；太大的話改成一個聊天室一個備份。
- 這台要先登入過 LINE 才能備份或還原：還原前請先登入備份時的同一個帳號，別的帳號的備份不收。
- 還原整份核對過才寫：密碼錯、檔案被截斷或改過都報錯，什麼都不寫。
- 還原的放在 `imports/`，跟匯入的一樣可以撤回；存檔那部分是一批，用原本的訊息編號去掉重複。匯入的批次用原本的編號放回去，
  撤回的還是撤回的；這裡已經有同一個編號的（含撤回的）就略過，不會自己放回來。同一份還原兩次不會多。
- 還原是一批一批寫的，每一批寫好才換上去，撤回的直接寫在撤回的位置。程式在中間被強制結束（斷電、kill）會留下已經寫好的那幾批，
  狀態跟備份裡一樣（撤回的還是撤回的）；再還原同一份一次就會補上沒寫到的，已經有的會略過。
- 只有要打密碼或 yes 的時候才需要終端機；參數都給齊了（txt 匯出、沒密碼的還原、`--no-password --yes`）可以在程式裡跑。

## VIP

在 TUI 裡對某個聊天室按 `Ctrl-P` 設成 VIP（名單存在 `~/.local/state/enil/vip`，一行一個
mid）。VIP 的新訊息一定要被看到，所以提醒是 daemon 發的，TUI 沒開也一樣：

- 有 omarchy 外掛在畫：螢幕中央彈一張大卡片，蓋在所有視窗上，讀過那個聊天室才消失。
- 沒有：`notify-send -u critical`，不會自己消失的系統通知（需要 libnotify）；macOS 是對話框。

「有沒有外掛在畫」看的是 state 目錄的 `overlay-ok`：外掛的彈窗真的載起來時，每分鐘碰它一次。
超過 150 秒沒更新（外掛沒裝、彈窗載入失敗、shell 掛了）daemon 就自己發系統通知。
還沒讀的提醒存在 `state.json` 的 `vip`，daemon 重開會讀回來。
- macOS：一個對話框，圖示是發話者的大頭貼（沒有就用 LINE 的圖示），按了才消失，讀過那個
  聊天室也會自己關。一個聊天室同時只有一個。
  按「前往回覆」，TUI 會打開那個聊天室（TUI 沒開的話，下次開的時候）。

正開著那個聊天室、而且 TUI 有焦點時不提醒。

## 加密

開啟後，存檔、登入憑證、匯入的聊天記錄和還沒讀的 VIP 提醒在硬碟上都是加密的。圖片與影片（`media/`）、
群發紀錄、VIP 名單不加密。先停掉 daemon，再執行：

```bash
npx tsx vault-cli.ts enable              # 開啟，並轉換既有的檔案
npx tsx vault-cli.ts status              # 有沒有開、鑰匙在哪、擋不住什麼、還剩多少明文、有沒有備份（daemon 開著也能用）
npx tsx vault-cli.ts disable             # 解回明文，鑰匙留著
npx tsx vault-cli.ts clean               # 刪掉開啟前留下的明文備份
npx tsx vault-cli.ts export-key <檔案>   # 用自訂密碼備份鑰匙（daemon 開著也能用）
npx tsx vault-cli.ts import-key <檔案>   # 換電腦或鑰匙不見時，從備份救回
npx tsx vault-cli.ts unlock              # 用開機密碼保管時，daemon 啟動後輸入
npx tsx vault-cli.ts lock                # 清掉 daemon 手上的鑰匙，之後要再 unlock（只有開機密碼保管的有用）
npx tsx vault-cli.ts move --store <來源> # 換保管方式（keyring、systemd、passphrase），存檔不重寫
npx tsx vault-cli.ts rotate              # 換一把新鑰匙，所有加密過的檔案重寫
npx tsx vault-cli.ts reset               # 鑰匙找不回來時：舊檔改名保留，再用 enable 重新開始
```

要 Node 22.13 以上，除了 `status`、`lock` 都要在終端機執行。

**鑰匙放哪裡**，`enable` 會問，也可以用 `--store` 指定：

| | 用在 | 擋不住什麼 |
|---|---|---|
| `keyring` | Windows、macOS、有桌面的 Linux | 電腦登入密碼太弱時，硬碟被拿走也擋不住 |
| `systemd` | 沒有桌面的 Linux，systemd 256 以上。開機自己解開，見下面 | 能自動開機，root 就拿得到；整台被搬走也擋不住。沒有 TPM 的話硬碟被拿走也擋不住 |
| `passphrase` | 任何平台。每次開機由人用 `unlock` 輸入，不能無人開機 | 密碼太弱 |
| `file` | 自己用 `ENIL_KEY_FILE` 給一個鑰匙檔（32 bytes 的 base64），daemon 的環境也要設。Windows 不能用 | 看那個檔放在哪。跟資料在同一顆硬碟會被拒絕，可以接受的話加 `--accept-same-disk` |

不管哪一種，用同一個帳號執行的程式都讀得到。

**沒有桌面的 Linux（伺服器、NAS）**。先看 systemd 的版本（`systemctl --version`）：

- **256 以上**：鑰匙交給 systemd，開機自己解開。
  1. 照上面「開機自動啟動」裝好 `enil.service`。
  2. 開 linger，沒有人登入也會啟動：`sudo loginctl enable-linger $USER`。
     **沒開 linger 的話，登出後 daemon 就停了**，開機後也要有人登入才會啟動。
  3. 停掉 daemon（`systemctl --user stop enil`），執行 `npx tsx vault-cli.ts enable --store systemd`，照指示備份鑰匙。
  4. `systemctl --user start enil`。之後重開機會自己解鎖。
- **250～255**：一般使用者不能請 systemd 保管鑰匙，改用系統服務 `enil-system.service`，由 systemd 解開後交給 enil。資料位置不變。
  先停掉 daemon（`systemctl --user stop enil`；daemon 開著時 enable 會直接拒絕），再執行 `npx tsx vault-cli.ts enable --store systemd`，
  它會依序印出下面這些指令；要用 sudo 的請自己執行，enil 不會自己提權。
  1. 產生一把鑰匙，放在關機就消失的地方。已經有這個檔時指令會失敗：可能是上次做到一半還沒交付，先確認做到第幾步，不要刪掉重來。
     `(set -o noclobber; umask 077; head -c 32 /dev/urandom | base64 > /dev/shm/enil-key)`
  2. `ENIL_KEY_FILE=/dev/shm/enil-key npx tsx vault-cli.ts enable --store file`，照指示備份鑰匙。
  3. 交給 systemd 加密，再刪掉明文的（用的是自己準備的鑰匙檔的話，改成那個檔的路徑，也不必刪）：
     `sudo mkdir -p -m 700 /etc/credstore.encrypted && sudo systemd-creds encrypt --name=enil-key /dev/shm/enil-key /etc/credstore.encrypted/enil-key && rm /dev/shm/enil-key`
  4. 停用 user service（`systemctl --user disable --now enil`），裝系統服務：
     `sed -e "s|@REPO@|$PWD|g" -e "s|@USER@|$USER|g" enil-system.service | sudo tee /etc/systemd/system/enil.service`，
     再 `sudo systemctl daemon-reload && sudo systemctl enable --now enil`。
- **249 以下，或沒有 systemd（例如容器）**：用 `--store passphrase`，每次開機由人執行 `unlock` 輸入密碼。

前兩種都是**能自動開機，root 就拿得到**，整台被搬走也一樣。擋得住的是資料夾被複製走；硬碟被拿走時，有 TPM 擋得住，
沒有 TPM 擋不住（解鎖用的鑰匙在同一顆硬碟）。換過主機板、清過 TPM、重灌或改過使用者名稱之後就解不開了，要用金鑰備份檔救回：

- **256 以上（user service）**：開機時 systemd 還沒準備好的話，daemon 會一直重試，不會當成鑰匙不見。
  真的解不開時 daemon 停在「鎖住」（`vault-cli.ts status` 看得到原因）。救回：
  1. `systemctl --user stop enil`
  2. `npx tsx vault-cli.ts import-key <備份檔> --store systemd`，輸入備份檔的密碼。
  3. `systemctl --user start enil`
- **250～255（系統服務）**：鑰匙是 systemd 在啟動 enil **之前**交進來的。交不進來時 daemon 沒有啟動，所以看不到「鎖住」；
  systemd 會照 `Restart=on-failure` 一直重試，每次都失敗（`systemctl status enil` 顯示 243/CREDENTIALS）。救回（改成開機密碼，之後每次開機要 `unlock`）：
  1. 先停掉重試：`sudo systemctl disable --now enil`
  2. `npx tsx vault-cli.ts import-key <備份檔> --store passphrase`，輸入備份檔的密碼，再訂一組開機密碼。
  3. 改用 user service 啟動。之前只裝過系統服務的，要先照上面「開機自動啟動」安裝 `enil.service`；
     然後 `systemctl --user enable --now enil`，再 `npx tsx vault-cli.ts unlock`。

**一定要備份鑰匙。** 電腦壞了或重灌之後，沒有備份檔和它的密碼，存檔就讀不回來。備份檔和電腦分開放。

**直接讀檔案的工具要改：**

| 原本 | 改成 |
|---|---|
| TUI | 更新到這一版再開啟。舊版搜尋會顯示找不到。連進來時 daemon 會提醒「可能太舊」；Windows 上只寫在 daemon 的 log |
| `jq … archive.jsonl` | `npx tsx cli.ts archive \| jq …`，條件不用改 |
| `tail -f archive.jsonl` | `npx tsx cli.ts archive --follow` |
| 讀 `state.json` | Linux 有記憶體資料夾（`/run/user/<uid>`）就不用改，硬碟上是捷徑。沒有的話，以及其他平台，只剩未讀數與登入狀態，內容改用 `npx tsx cli.ts state` |
| cc-mods-enil 的訊息搜尋 | 等它更新，之前會找不到 |

**刪除不保證清除。** 轉換前的存檔與每一批匯入會先留一份 `.plain-backup`，重開機後確認現在的檔案整份解得開、備份的訊息都還在才自動刪掉（匯入的那一批被真正刪掉時，它的備份會先刪），
想提早就用 `clean`。但檔案刪掉後，硬碟（尤其是 SSD）、雲端同步、檔案歷程記錄、Time Machine、快照裡都可能還有舊的明文。
要徹底擋住，請用全碟加密。

要換回舊版 enil，先執行 `disable`。忘了的話舊版會報錯停住，不會弄壞檔案，換回新版就好。
還有解不開的內容（別把鑰匙加密的、寫到一半斷掉的）時 `disable` 不會關，會說是哪個檔、哪幾行；不要了就把它移到別的資料夾再關。
做到一半遇到硬碟滿或檔案被占用時，會說哪些已解回、哪些沒完成，排除原因後再執行一次 `disable`。
開啟或關閉被中斷時留下的暫存檔可能是明文，`status` 會列出來，再執行一次 `enable` 或重新啟動 daemon 會清掉。
開關加密的指令與 daemon 不能同時跑，同一個資料夾一次只能有一個。

**換鑰匙（`rotate`）** 會把所有加密過的檔案（含匯入、撤回的批次與提醒）改用新鑰匙重寫。做到一半斷掉時兩把都留著，
再執行一次會接著做。寫到一半斷掉的殘行（格式就不完整）用哪把都解不開，原樣留著並計數；格式完整的行就算是檔案最後一行、後面沒有換行，也照常換。
看起來完整、舊鑰匙卻解不開的行會擋住收尾，請移走再跑。
只有舊的那把不見、而資料都已經換成新的，照樣做得完；還有資料要靠它時會說缺哪一把。
全部換完後會請你重新匯出金鑰備份，匯出了才刪舊鑰匙；在那之前 `status` 會提醒（從沒備份過是「還沒有備份」，有舊的是「過期了」）。
舊的備份只打得開換之前留下的檔案副本，拿去匯入現在的資料會說明原因、不改檔案。換鑰匙只保護之後的檔案，別人已經拿走的舊副本救不回來。
鑰匙放在 `file` 的不能換，先 `move` 到別的保管方式。

**換保管方式（`move`）** 是同一把鑰匙，存檔不重寫，金鑰備份也不用重新匯出。新的存好、讀回來對得上才改設定，改好才刪舊的；中途失敗舊的照樣能用。
從外面給的鑰匙檔（`file`）搬出來時，那個檔不是 enil 建的，不會刪，要不要留請自己決定。

**鑰匙找不回來（`reset`）**：有金鑰備份檔和密碼的話用 `import-key`，全部救得回來。真的沒有才用 `reset`：
鑰匙拿得到、或只是暫時讀不到時不能用；開機密碼保管的會先問密碼，忘了直接按 Enter。要輸入 `reset` 確認。
存檔、登入憑證（之後要重新掃 QR）、匯入的批次、提醒（加密或還沒轉完的明文都算）與 `vault.json`
會改名成 `原名.locked-日期` 留著，不刪任何東西。
確認後會先把要改名的清單（每個檔的新名與內容雜湊）存成 `reset.json`，中途斷掉的話再執行一次 `reset` 只接著改這份清單上的檔，不再問、也不碰別的，做完就刪掉它。
資料夾是複製過來的、改好的原名又出現新檔、或還沒改的檔換過內容時，不會接著做，要重新確認。
有檔案暫時讀不了、不確定還有沒有資料要靠舊鑰匙時也不准，請稍後再試。
只剩改名過的檔時不能再 `reset`。之後先執行 `enable` 用新鑰匙重新開始，做完才啟動 daemon。
日後找到這把鑰匙的備份和密碼，把改名的檔改回原名放進另一個空的資料夾，用 `ENIL_STATE_DIR` 指到那裡再 `import-key`，加密過的部分就解得開。

**上鎖（`lock`）** 只對開機密碼保管的有用：daemon 會清掉手上的鑰匙並**結束**，收訊息和提醒都停了。
由 systemd 之類啟動的會自己重新啟動，停在等待解鎖；直接執行的（例如 Windows）要自己再啟動，再 `unlock`。

## 手機入口

iPhone app（[enil-ios](../enil-ios)）不自己登入 LINE，它連回 daemon。同一套協定走 TCP，
差別只有第一筆必須是 `{"cmd":"auth","token":"…"}`。daemon 只聽 `127.0.0.1`，對 tailnet 開放交給 Tailscale：

```bash
openssl rand -hex 32 > ~/.local/state/enil/remote-token && chmod 600 ~/.local/state/enil/remote-token
systemctl --user restart enil
tailscale serve --bg --tcp 5463 tcp://127.0.0.1:5463
```

沒有 `remote-token` 就不開這個入口。埠用 `ENIL_REMOTE_PORT` 改。拿到 token 的人能讀寫整個 LINE 帳號。

VIP 訊息要在手機上跳來電畫面的話（同一個聊天室 60 秒內只響一次），另外放一份 `~/.local/state/enil/apns.json`：

```json
{ "keyId": "…", "teamId": "…", "bundleId": "io.github.unayung.Enil", "keyFile": "/path/to/AuthKey_….p8" }
```

## omarchy 外掛

在獨立的 repo：**[omarchy-line](https://github.com/Unayung/omarchy-line)**

```bash
omarchy plugin add https://github.com/Unayung/omarchy-line.git --enable
```

它只讀 `state.json`，本身不碰 LINE。點圖示會開 `~/.local/bin/enil`（沒有的話找舊名 `enil-tui`）。

## 對外契約

任何東西照這個契約來都能取代 enil，消費者不需要知道對面是誰。

**`~/.local/state/enil/state.json`** —— 原子寫入（先寫 `.tmp` 再 rename），
所以監看者不會讀到寫到一半的內容。

```jsonc
{
  "me": { "mid": "u…", "displayName": "…" },   // 未登入時為 null
  "updatedAt": 1787740000000,                   // 用來判斷 daemon 是否還活著
  "login": { "status": "starting|idle|qr|pin|ok|error", "qrPng": "…", "url": "…", "pin": "…" },
                                                // idle = 沒憑證，等人主動要求 QR
  "chats": [{ "mid": "…", "name": "…", "type": "USER|GROUP|ROOM",
              "unread": 0, "lastTime": 0, "lastText": "…", "lastFrom": "…",
              "avatar": "/…/media/avatar-…" }], // 最近 50 個；avatar 可能沒有
  "vip": [{ "id": "…", "chat": "…", "name": "…", "from": "…", "text": "…", "time": 0,
            "avatar": "/…/media/avatar-…" }],   // VIP 還沒被讀的訊息，聊天室讀過就移除；
                                                // avatar 是發話者的，事後才補上，可能沒有
  "missing": [{ "chat": "…", "name": "…", "from": 0, "to": 0 }]
                                                // 離線太久、補不回來的區間（毫秒）
}
```

**`~/.local/state/enil/sock`** —— unix socket（Windows 是 named pipe，見[上面](#windows)），一行一個 JSON 請求，回一行 JSON。
請求可帶 `id`，回應原樣奉還（同時發多筆才不會對錯）。`history` 的 `before` 給某則
訊息 id 就取「那則之前」的，用來往前翻頁 —— 注意錨點那則會被重複回傳，呼叫端要去重。
起點哪裡都找不到（例如那批匯入撤回了）會回錯誤「翻頁起點已失效，請重新整理」。

`history`、`squareRead`、`search`、`archive`（帶 `imported`）的回應，匯入的有幾批讀不了時，會跟 `data` 並列多一個
`missingImports: [{import,error}]`：其他的照給，但要讓人知道少了。

| cmd | 參數 | 回傳 |
|---|---|---|
| `state` | — | 上面那份快照，多一個 `features`：這一版支援的功能（`search` `archive` `squareChats` `official` `import`），舊版沒有 |
| `login` | — | 觸發 QR 登入（沒有快取憑證時） |
| `chats` | `limit` `query` | 聊天室陣列（含 `lastText`／`lastFrom` 預覽；前 60 個帶 `avatar`）。官方帳號多 `official: true`，不確定就沒有 |
| `history` | `chat` `count` `markRead` `before` | 訊息陣列（舊到新） |
| `send` | `chat` `text` `mentions` | `{sent:true}`。`mentions` 是 `[{mid,start,end}]`，位置是 `text` 的 UTF-16 索引 |
| `unsend` | `messageId` | `{unsent:true}`（只能收回自己的，LINE 限 24 小時內） |
| `react` | `messageId` `type` | `{reacted:true}`。`type`：`NICE` `LOVE` `FUN` `AMAZING` `SAD` `OMG`，`UNDO` 收回自己的回應 |
| `members` | `chat` | 群組成員 `[{mid,name}]`，不含自己 |
| `contacts` | — | 好友清單 `[{mid,name,official?}]`，含還沒聊過的人（快取 10 分鐘） |
| `sendSticker` | `chat` `sticker:{id,pkg,ver}` | `{sent:true}` |
| `stickerImage` | `id` | 某張貼圖的圖檔 `{path, animated}`：有動畫版就給 APNG（`animated: true`），沒有就是靜態圖 |
| `stickerPacks` | — | 擁有的貼圖組 `[{pkg,ver,name,stickers:[id]}]`，最近下載的在前（快取 30 分鐘） |
| `sendFile` | `chat` `path` | `{oType,e2ee}` |
| `download` | `messageId` `preview` | `{path}` |
| `squares` | — | 加入的 OpenChat |
| `squareHistory` | `chat` `count` | 某個 OpenChat 最近的訊息，最多 300 則。剛啟動、還沒讀到最新，或 daemon 還沒看過這個聊天室，會回錯誤 |
| `squareChats` | — | 社群裡的聊天室（`m` 開頭），最近有訊息的在前：`{mid,type:"SQUARE",name}`，知道才有 `squareMid` `squareName`，有存檔才有 `lastTime` `lastText` `lastFrom`。沒有未讀數；啟動後沒出現過事件、也沒有存檔的列不出來 |
| `squareRead` | `chat` `count` `before` | 某個聊天室的訊息（舊到新，格式同 `history`，但不含 `before` 那則）。存檔加上記憶體裡的最近 300 則；剛啟動、還沒讀到最新的時候只有存檔。沒有更舊的回空陣列；`before` 找不到回錯誤「翻頁起點已失效，請重新整理」，要從第一頁重拿。不向 LINE 請求、不標已讀 |
| `file` | `path` | `{b64}`：媒體快取裡某個檔案的內容。給不在同一台機器上的消費者（手機）用 |
| `sendData` | `chat` `name` `b64` | `sendFile` 的遠端版，檔案內容跟著請求來 |
| `push-register` | `token` `sandbox` | 登記手機的 VoIP 推播 token |
| `importPreview` | `path` 或 `upload`（只能給一個），其他選填：`chat` 或 `separate`、`me` `people:{名字:mid}` `names` `dateOrder` `shiftHours` | 匯入的預覽，不寫檔：對到的 `chat` 或 `candidates`、`people`、`total` `duplicates` `added` `from` `to`、`unknown`（讀不懂的行）、`warnings`、`sample`。`questions` 不是空的要先回答；有 `refused` 就不能匯入；`already` 是匯入過同一個檔 |
| `importRun` | 同上，加 `again` | 匯入，多回一個 `id`。同一個檔匯入過就回錯誤，`again: true` 才會再匯入 |
| `imports` | — | 匯入紀錄，新的在前。`removed: true` 是撤回的，有 `error` 的讀不了 |
| `importUploadStart` | `size`（位元組）、`sha256`（整個檔，十六進位），選填 `name` | 網頁傳檔匯入的第一步。回 `{upload, received, size, chunk, done}`。同一個檔（大小與雜湊都一樣）還留著時，回同一個 `upload` 和已經收到多少，從 `received` 接著傳。超過 32 MB 會拒絕，請在電腦上用 `cli.ts import`。一次只收一個檔，正在收別的會拒絕 |
| `importUploadChunk` | `upload`、`offset`、`b64` | 傳一段，解開 base64 後最多 `chunk`（1 MB），`offset` 要等於已收到的 `received`，不對時錯誤會講要從哪裡接。回應同上；收齊時核對 `sha256`，對不上就整個丟掉、回錯誤。收齊後把 `upload` 放進 `importPreview`、`importRun` 取代 `path`，匯入完就丟掉 |
| `importUploadCancel` | 選填 `upload` | 不傳了，回 `{canceled: true}`。不給 `upload` 就取消正在收的那個。預覽或匯入正在用、或沒有這次上傳時不取消，回 `{canceled: false, reason}` |
| `importRemove` `importRestore` `importDelete` | `import` | 撤回、放回來、刪掉（只刪撤回的）。`import` 是匯入的 `id` |
| `importEdit` | `import`，`chat` 或 `separate`、`me` `people`、`preview` | 改對應，沒給的不變。`people` 給空字串是取消對應。換聊天室時自動對到的會重新對；手動指定、但不是新聊天室現在成員的也重新對（社群查不到成員，一律算不是），列在 `confirm: [{name,was}]`，請人確認。`preview: true` 只看結果，不寫 |
| `exportTxt` | 選填 `chat`、`download` | 匯出 txt 用的內容 `{chats:[{mid,name,direct,messages}], unreadable?}`，去掉重複、舊到新；不給 `chat` 是全部。`unreadable` 是存檔有幾行解不開、沒算進去。`download: true` 是網頁用的：做好官方格式的 txt，回 `{download,name,size,sha256,chunk,total,unreadable?}`，見下面的「網頁下載」；這時一定要給 `chat`，全部匯出只在電腦上用 `cli.ts export --all`。只能在這台電腦用 |
| `export-key` | `passphrase`，加上 `path` 或 `download: true` | 金鑰備份。給 `path`：寫到這台電腦上的那個檔，讀回來解開一次，對得上才記「已備份」，回 `{exported: true}`。`download: true` 是網頁用的：不寫檔，在記憶體做好並解開驗證一次，回 `{content, confirm}`（備份檔的內容與一次性的確認編號）。**這時還不算備份過**：檔案完整存下來後送 `export-key-confirm`。只能在這台電腦用 |
| `export-key-confirm` | `confirm` | 網頁下載的備份檔已經存好，這時才在 `vault.json` 記下哪一把、哪一天備份過，回 `{confirmed: true}`。編號只能用一次，10 分鐘後或背景程式重開後失效；用過、過期、亂給、或鑰匙在那之後換過都拒絕，不記。只能在這台電腦用 |
| `exportBackup` | 選填 `chat`、`download`、`passphrase` | 完整備份用的內容 `{meta:{account,chat,created},content:{archive,batches}}`，沒加密，檔案由呼叫的人寫。`download: true` 是網頁用的：做好 `.enilbackup`（跟 `cli.ts backup` 同一段程式、同一個格式），回 `{download,name,size,sha256,chunk,encrypted}`；有 `passphrase` 就加密（至少 12 個字，太好猜的會拒絕），沒有就是明文。有讀不了的行或批次、或超過 400 MB 就回錯誤。這台沒登入過 LINE 也回錯誤。只能在這台電腦用 |
| `exportChunk` | `download`、`offset` | 拿一段，回 `{offset, b64, done}`，`b64` 解開後最多 `chunk`（1 MB）。`offset` 可以是 0 到 `size - 1` 的任何位置，斷線後從已經拿到的地方接著拿 |
| `exportCancel` | 選填 `download` | 拿完或不要了，回 `{canceled: true}`，記憶體裡的內容清掉。不給 `download` 就丟掉現在那份；沒有這份時回 `{canceled: false, reason}` |
| `importBackup` | `path`，選填 `passphrase` `preview` | 從 `.enilbackup` 還原，帳號要跟這台登入過的一樣。回 `{total, archive:{added,duplicates,id}, imports:{added,duplicates}}`；`preview: true` 只算不寫。`archive.id` 是存檔那批的匯入 `id`，可以 `importRemove` |
| `importedChats` | — | 另外放的聊天室 `[{mid,name,lastTime,readOnly:true}]`，`mid` 是 `imported-` 開頭。`history` 讀得到，傳訊息會回錯誤 |
| `vip` | `chat` `on` | VIP 名單 `[mid]`。帶 `chat` 就是設定（`on: true`）或取消，不帶只讀 |
| `subscribe` | — | 見下 |

**網頁下載**：`exportTxt` 或 `exportBackup` 帶 `download: true` → 從 `offset: 0` 起一直 `exportChunk`，每次 `offset` 加上這段解開後的長度，直到 `done` → 接起來核對 `sha256` → `exportCancel`。
做好的檔只放在 daemon 的記憶體，不寫暫存檔；一次只放一份，**後開始**的匯出會取代先開始的，不管誰先做好（舊的 `download` 會回「重新匯出」；先開始、還沒做好的那個請求會回錯誤）。備份一次只做一份，其他的排隊。做不成（太大、出錯）時，原本那份照樣留著。10 分鐘沒拿就丟掉，每拿一段重新計時。
密碼不會出現在 log 或錯誤訊息裡。**從網頁匯出全部（不給 `chat` 的 `exportBackup`）一定要設密碼，並且先重新驗證一次 PIN 或通行金鑰**：這條由網頁／gateway 執行，daemon 不另外擋，所以接的時候一定要做。

上傳的檔只放在記憶體，10 分鐘沒動靜就丟掉。重新計時的時機：同一個檔再 `importUploadStart`、每收到一段、每次預覽或匯入用完（成功的匯入除外）。
預覽或匯入正在用的時候不會過期，也不能取消；匯入成功才丟掉，失敗了可以修正後再匯入同一個 `upload`。

`subscribe` 把那條連線變成推送用的：先回一行 `{ok:true}`，之後每有事件就寫一行
`{"event":…,"data":…}`，直到連線關閉。登入前就能訂。請求照舊另開連線，不要跟訂閱共用。

| event | data |
|---|---|
| `message` | 一則新訊息（推送來的，或對帳時補抓的） |
| `square-message` | OpenChat 的一則新訊息。daemon 每 10 秒拉一次，所以會慢一點。圖片在背景下載，這裡還沒有 `mediaPath`，抓好才補進存檔，不會再推一次 |
| `square-ready` | `{chat}`：這個 OpenChat 聊天室讀到最新了，`squareRead` 的第一頁要重拿，先前只有存檔的部分 |
| `edit` | 編輯後的訊息（`id` 跟原本那則一樣） |
| `unsend` | `{chat, messageId}`。同一次收回可能推兩次 |
| `read` | `{chat, reader, messageId}`：誰讀到哪則 |
| `chat-read` | `{chat}`：我在別的裝置（手機）讀了這個聊天室 |
| `reaction` | `{chat, messageId, from, type}` |

### 漏訊息與斷線

linejs 3.4.2 會自己重連一般的斷線。它看不出來的兩種，daemon 處理：

- **推送卡死**（連線還在，但不再送東西）：daemon 每分鐘對帳，伺服器上有、我們沒收到的訊息
  會補抓回來，照常存檔、推送、觸發 VIP 提醒。連續兩輪都要補、而且三分鐘沒收到任何推送，
  就判定推送死了，結束 process 讓 systemd 重開。
- **daemon 停了一段時間**：重開後從存檔的最後一則接著補，停幾天都補。聊天室最後一則在 24 小時內的，
  最近 10 則照常提醒；更舊的只進存檔，不提醒也不推給訂閱者。
  - 分批補：每輪（一分鐘一輪）最多翻 10 頁；提醒用的那頁取最近 10 則，舊訊息每頁最多 50 則。
    舊訊息一次啟動最多翻 300 頁，用完隔天繼續。
    中途關掉再開會接著補。查名字、解密需要的請求另計。
  - 讀不到的聊天室會隔久一點再試，不擋其他的；試過幾次仍然不行才算補不回來。
  - LINE 只留約兩週。更早的補不回來，log 會寫出哪個聊天室、從何時到何時缺，`state` 的 `missing` 也有。
  - 存檔是空的（第一次跑）不會補。OpenChat 不在這裡面。
- **被踢下線**（在別台登入、在手機上登出）：state 的 `login` 變成 `error`，TUI 會切到登入畫面。

## 繞過的 linejs 問題

目前用 `@evex/linejs` 3.4.2。有四個問題是在這裡繞過的（其中兩個上游已修，繞法留著
當保險）：`loginWithQR` 不看快取憑證、rotate 後的 refresh token 沒存、E2EE 金鑰挑錯
把、E2EE 影片的驗證碼算法不同導致一律下載失敗。細節與「為什麼長這樣」在
[`CLAUDE.md`](CLAUDE.md)，改 `login.ts`／`line.ts` 之前先讀。

## 注意

- 登入憑證在 `~/.local/state/enil/storage.json`（權限 0600），**不要提交也不要複製**
  到別台機器 —— 兩邊同時用會互相洗掉。
- 媒體快取在 `~/.local/state/enil/media/`，權限 0600。
- 測試要送訊息時，送到自己的聊天室（`chats` 裡 mid 等於 `state.me.mid` 那個），
  不要拿真人試。
