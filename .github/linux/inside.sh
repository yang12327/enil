#!/usr/bin/env bash
# 只屬於這個 fork：在容器或 VM 裡跑的「沒有桌面的 Linux」情境，以 root 執行。用法：inside.sh <步驟>
# 不登入 LINE：狀態資料夾裡沒有憑證，daemon 只會停在 idle，不會產生 QR。資料都是假的。
set -euo pipefail
U=enil
H=/home/$U
REPO=$H/enil
STATE=$H/.local/state/enil
UID_=$(id -u $U)
as() { runuser -u $U -- env HOME=$H LANG=C.UTF-8 PATH=/usr/local/bin:/usr/bin:/bin XDG_RUNTIME_DIR=/run/user/$UID_ "$@"; }
in_repo() { as bash -c "cd $REPO && $*"; }
user_ctl() { as systemctl --user "$@"; }
status() { in_repo "npx tsx cli.ts state 2>/dev/null" | jq -r '.vault.status // empty' 2>/dev/null || true; }
# 等到 vault 的狀態是 $1，最多 $2 秒
wait_for() {
  local want=$1 limit=${2:-90} now=""
  for ((i = 0; i < limit; i += 3)); do
    now=$(status)
    [ "$now" = "$want" ] && { echo "vault 狀態：$now（約 ${i} 秒）"; return 0; }
    sleep 3
  done
  echo "::error::等不到 vault 狀態 $want，最後是「$now」"
  journalctl --no-pager -n 60 | grep -v 'runuser\|pam_unix' || true
  if [ -d /run/credentials ]; then
    echo "-- /run/credentials"; ls -laR /run/credentials 2>&1 | head -20
    findmnt -R /run/credentials 2>&1 | head; command -v getfacl >/dev/null && getfacl -R /run/credentials 2>&1 | head -20
    pid=$(systemctl show -p MainPID --value enil 2>/dev/null || echo 0)
    [ "${pid:-0}" != 0 ] && { echo "-- 服務看到的"; nsenter -t "$pid" -m ls -la /run/credentials/enil.service 2>&1; nsenter -t "$pid" -m findmnt /run/credentials/enil.service 2>&1; }
  fi
  return 1
}
fake_archive() {
  as mkdir -p -m 700 $STATE
  as bash -c "umask 077; echo '{\"id\":\"ci-1\",\"chat\":\"ci-chat\",\"from\":\"ci\",\"text\":\"CI 用的假訊息\",\"at\":1}' > $STATE/archive.jsonl"
}
sealed() { head -c 4 $STATE/archive.jsonl | grep -q '^enil' || { echo "::error::archive.jsonl 沒有加密"; exit 1; }; }
# 只看 enil 這個帳號（VM 是經 SSH 用另一個帳號操作的）。systemd 256 起 linger 啟動的 user manager 自己算一個 manager 類的 session，不是有人登入。
# 列舉或查 Class 失敗一律算失敗，不能把查不到當成沒有人登入。
no_login() {
  local list s class bad=0
  list=$(loginctl list-sessions --no-legend) || { echo "::error::loginctl 列不出 session"; exit 1; }
  echo "$list"
  for s in $(echo "$list" | awk -v u=$U '$3 == u {print $1}'); do
    class=$(loginctl show-session "$s" -p Class --value) || { echo "::error::查不到 session $s 的 Class"; exit 1; }
    [ -n "$class" ] || { echo "::error::session $s 的 Class 是空的"; exit 1; }
    case $class in manager | manager-early) ;; *) echo "::error::$U 有 $class 類的 session $s，不算沒有登入"; bad=1 ;; esac
  done
  [ $bad = 0 ] || exit 1
  echo "$U 沒有登入 session（只有 linger 的 manager），daemon 是開機時自己啟動的"
}
fingerprint() { sha256sum $STATE/vault.json $STATE/key-*.cred 2>/dev/null; }

case "$1" in
  boot-wait)
    systemctl is-system-running --wait || true
    systemctl --version | head -1 ;;

  # ---- systemd 256 以上：user service ＋ linger ＋ --store systemd
  user-setup)
    loginctl enable-linger $U
    fake_archive
    in_repo ".github/linux/vault.exp enable-systemd $H/backup.enilkey"
    jq -e '.store == "systemd" and .on' $STATE/vault.json >/dev/null
    ls $STATE/key-*.cred >/dev/null
    sealed
    as mkdir -p $H/.config/systemd/user
    sed "s|@REPO@|$REPO|" $REPO/enil.service | as tee $H/.config/systemd/user/enil.service >/dev/null
    for _ in $(seq 30); do user_ctl is-system-running >/dev/null 2>&1 && break; sleep 1; done
    user_ctl daemon-reload
    user_ctl enable --now enil
    wait_for ok ;;

  # 保管處暫時拿不到（systemd-creds 還沒準備好）：要一直重試，不能當成沒有鑰匙
  user-not-ready)
    before=$(fingerprint)
    # 換掉指令本身（服務的 PATH 會被 login profile 重設，用 PATH 蓋不住），旗標在就回 systemd 還沒準備好時的錯誤
    real=$(command -v systemd-creds)
    mv "$real" "$real.ci-real"
    printf '#!/bin/sh\n[ -e /tmp/ci-creds-down ] && { echo "Failed to connect to io.systemd.Credentials: No such file or directory" >&2; exit 1; }\nexec %s.ci-real "$@"\n' "$real" > "$real"
    chmod 755 "$real"
    trap 'mv -f "$real.ci-real" "$real"' EXIT
    touch /tmp/ci-creds-down
    user_ctl restart enil
    wait_for locked 60
    sleep 15 # 至少重試過一輪
    [ "$(status)" = locked ] || { echo "::error::拿不到鑰匙卻不是 locked"; exit 1; }
    journalctl --no-pager _UID=$UID_ | grep -q '會自動再試' || { echo "::error::log 沒說會再試"; exit 1; }
    [ "$(fingerprint)" = "$before" ] || { echo "::error::拿不到鑰匙時改了設定或鑰匙"; exit 1; }
    rm /tmp/ci-creds-down
    wait_for ok 120 ;;

  user-after-reboot)
    wait_for ok 120
    no_login
    sealed ;;

  # 換過 TPM（或主機板）：解不開，停在 locked；用金鑰備份救回
  user-tpm-swapped)
    wait_for locked 120
    user_ctl stop enil
    in_repo ".github/linux/vault.exp import-systemd $H/backup.enilkey"
    user_ctl start enil
    wait_for ok ;;

  # ---- systemd 250～255：系統服務交鑰匙（--store file）
  system-setup)
    out=$(in_repo ".github/linux/vault.exp enable-systemd-refused" || true)
    echo "$out" | grep -q "鑰匙不能放在 systemd。沒有更動任何檔案" || { echo "::error::--store systemd 沒有說明就停住：$out"; exit 1; }
    echo "$out" | grep -q "LoadCredentialEncrypted" || { echo "::error::沒有提到系統服務的做法"; exit 1; }
    [ ! -e $STATE/vault.json ] || { echo "::error::被拒絕卻建了 vault.json"; exit 1; }
    fake_archive
    as bash -c 'umask 077; head -c 32 /dev/urandom | base64 > /dev/shm/enil-key'
    in_repo "ENIL_KEY_FILE=/dev/shm/enil-key .github/linux/vault.exp enable-file $H/backup.enilkey"
    jq -e '.store == "file" and .on' $STATE/vault.json >/dev/null
    sealed
    mkdir -p -m 700 /etc/credstore.encrypted
    systemd-creds encrypt --name=enil-key /dev/shm/enil-key /etc/credstore.encrypted/enil-key
    rm -f /dev/shm/enil-key
    sed -e "s|@REPO@|$REPO|g" -e "s|@USER@|$U|g" $REPO/enil-system.service > /etc/systemd/system/enil.service
    systemctl daemon-reload
    systemctl enable --now enil
    wait_for ok
    [ -S $STATE/sock ] || { echo "::error::socket 不在原本的資料夾"; exit 1; }
    [ ! -e /root/.local/state/enil ] || { echo "::error::系統服務把資料放到別的地方"; exit 1; }
    echo "資料位置：$STATE（沒變）" ;;

  # 換過 TPM：systemd 交不出鑰匙，系統服務根本起不來；改用開機密碼救回
  system-tpm-swapped)
    # 要看到的是鑰匙交不進來（243/CREDENTIALS），別的啟動故障不算
    for _ in $(seq 20); do journalctl --no-pager -u enil -b | grep -q 'status=243/CREDENTIALS' && break; sleep 3; done
    journalctl --no-pager -u enil -b -n 15 | grep -v 'runuser\|pam_unix' || true
    journalctl --no-pager -u enil -b | grep -q 'status=243/CREDENTIALS' || { echo "::error::換了 TPM 卻沒看到 243/CREDENTIALS"; exit 1; }
    echo "換 TPM 後系統服務交不到鑰匙（243/CREDENTIALS），systemd 一直重試"
    systemctl disable --now enil
    in_repo ".github/linux/vault.exp import-passphrase $H/backup.enilkey"
    jq -e '.store == "passphrase"' $STATE/vault.json >/dev/null
    # 經 SSH 時背景程序會讓連線一直不結束，所以交給 systemd 另外跑
    systemd-run --quiet --uid=$U --setenv=HOME=$H --setenv=LANG=C.UTF-8 -p WorkingDirectory=$REPO /usr/local/bin/npx tsx daemon.ts
    wait_for need-passphrase 60
    in_repo ".github/linux/vault.exp unlock"
    wait_for ok ;;

  system-after-reboot)
    wait_for ok 120
    no_login
    [ -S $STATE/sock ]
    sealed ;;

  # ---- 沒有 systemd、沒有 D-Bus：開機密碼
  plain)
    [ ! -d /run/systemd/system ] || { echo "::error::這個容器有 systemd"; exit 1; }
    ! pgrep -x dbus-daemon >/dev/null || { echo "::error::這個容器有 D-Bus"; exit 1; }
    fake_archive
    in_repo ".github/linux/vault.exp enable-passphrase $H/backup.enilkey"
    jq -e '.store == "passphrase" and .on' $STATE/vault.json >/dev/null
    sealed
    in_repo "setsid nohup npx tsx daemon.ts > $H/daemon.log 2>&1 < /dev/null &"
    wait_for need-passphrase 60
    in_repo ".github/linux/vault.exp unlock"
    wait_for ok ;;

  *) echo "不認得的步驟：$1"; exit 2 ;;
esac
