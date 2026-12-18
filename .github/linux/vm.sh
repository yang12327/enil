#!/usr/bin/env bash
# 只屬於這個 fork：在 runner 裡開一台 UEFI＋模擬 TPM（swtpm）的 VM，真的重開機。步驟跟容器一樣（inside.sh）。
# 用法：vm.sh user（Ubuntu 26.04，systemd 259：重開機、再換一顆 TPM）／vm.sh system（Ubuntu 24.04，systemd 255：系統服務、重開機）
set -euo pipefail
flow=$1
W=$RUNNER_TEMP/vm
mkdir -p "$W"
cd "$W"
case $flow in
  user) url=https://cloud-images.ubuntu.com/resolute/current/resolute-server-cloudimg-amd64.img ;;
  system) url=https://cloud-images.ubuntu.com/noble/current/noble-server-cloudimg-amd64.img ;;
esac
curl -fsSL --retry 3 -o base.img "$url"
echo "映像：$url"
cp /usr/share/OVMF/OVMF_VARS_4M.fd vars.fd
qemu-img create -q -f qcow2 -F qcow2 -b base.img disk.qcow2 12G
ssh-keygen -q -t ed25519 -N '' -f key
cat > user-data <<UD
#cloud-config
users:
  - name: ci
    sudo: ALL=(ALL) NOPASSWD:ALL
    shell: /bin/bash
    ssh_authorized_keys: ["$(cat key.pub)"]
  - name: enil
    shell: /bin/bash
packages: [expect, jq, tpm2-tools]
UD
cloud-localds seed.img user-data

start_tpm() { mkdir -p tpm; swtpm socket --tpmstate dir=tpm --ctrl type=unixio,path=tpm/sock --tpm2 --daemon; }
start_vm() {
  qemu-system-x86_64 -enable-kvm -cpu host -m 2048 -smp 2 -machine q35 \
    -drive if=pflash,format=raw,readonly=on,file=/usr/share/OVMF/OVMF_CODE_4M.fd -drive if=pflash,format=raw,file=vars.fd \
    -drive file=disk.qcow2,if=virtio -drive file=seed.img,if=virtio,format=raw \
    -netdev user,id=n,hostfwd=tcp:127.0.0.1:2222-:22 -device virtio-net-pci,netdev=n \
    -chardev socket,id=chrtpm,path=tpm/sock -tpmdev emulator,id=tpm0,chardev=chrtpm -device tpm-tis,tpmdev=tpm0 \
    -display none -serial file:serial.log -daemonize -pidfile qemu.pid
}
SSH=(ssh -q -i key -p 2222 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=5 ci@127.0.0.1)
wait_ssh() {
  for _ in $(seq 120); do "${SSH[@]}" true 2>/dev/null && return 0; sleep 3; done
  echo "::error::VM 連不上"; tail -n 50 serial.log; exit 1
}
step() { echo "::group::$1"; "${SSH[@]}" sudo bash /home/enil/enil/.github/linux/inside.sh "$1"; echo "::endgroup::"; }
# qemu 結束時會刪掉 pid 檔
wait_off() {
  local pid; pid=$(cat qemu.pid 2>/dev/null) || return 0
  for _ in $(seq 60); do [ -e "/proc/$pid" ] || return 0; sleep 2; done
  kill "$pid"; sleep 2
}
trap 'tail -n 40 serial.log 2>/dev/null || true' EXIT

start_tpm; start_vm; wait_ssh
"${SSH[@]}" sudo cloud-init status --wait >/dev/null || true
if [ "$flow" = user ]; then "${SSH[@]}" sudo systemd-analyze has-tpm2 || { echo "::error::VM 裡的 TPM 不完整"; exit 1; }; fi
node_home=$(dirname "$(dirname "$(command -v node)")")
tar -C "$node_home" -cf - . | "${SSH[@]}" 'sudo mkdir -p /opt/node && sudo tar -xf - -C /opt/node && for b in node npx npm; do sudo ln -sf /opt/node/bin/$b /usr/local/bin/$b; done'
tar -C "$GITHUB_WORKSPACE" --exclude=.git -cf - . | "${SSH[@]}" 'sudo mkdir -p /home/enil/enil && sudo tar -xf - -C /home/enil/enil && sudo chown -R enil:enil /home/enil/enil'
# 重開前後的 boot_id 要不一樣，才算真的重開過（只等到 SSH 連得上，可能根本沒重開）
boot_id() { "${SSH[@]}" cat /proc/sys/kernel/random/boot_id; }
# 兩次 boot_id 都要讀得到而且不同
changed_boot() { [ -n "$1" ] && [ -n "$2" ] && [ "$1" != "$2" ] || { echo "::error::boot_id 沒變或讀不到（$1 → $2），VM 沒有真的重開"; exit 1; }; echo "boot_id：$1 → $2"; }
reboot_vm() {
  echo "== 真的重開機（TPM 不變）"
  local before; before=$(boot_id)
  "${SSH[@]}" sudo systemctl reboot || true
  sleep 10; wait_ssh
  changed_boot "$before" "$(boot_id)"
  step boot-wait
}
swap_tpm() {
  echo "== 關機、換一顆新的 TPM、開機"
  local before; before=$(boot_id)
  "${SSH[@]}" sudo systemctl poweroff || true
  wait_off
  pkill -x swtpm || true
  rm -rf tpm
  start_tpm; start_vm; wait_ssh
  changed_boot "$before" "$(boot_id)"
  step boot-wait
}
step boot-wait
if [ "$flow" = system ]; then
  step system-setup; reboot_vm; step system-after-reboot
  swap_tpm; step system-tpm-swapped
  "${SSH[@]}" sudo systemctl poweroff || true
  echo "通過：VM（systemd 255，系統服務）"; exit 0
fi
step user-setup; reboot_vm; step user-after-reboot

swap_tpm
step user-tpm-swapped
"${SSH[@]}" sudo systemctl poweroff || true
echo "通過：VM（模擬 TPM）"
