#!/usr/bin/env bash
# 只屬於這個 fork：在 runner 裡開一台有模擬 TPM（swtpm）的 VM，真的重開機，再換掉 TPM。
# 步驟跟容器一樣（inside.sh），差別是開機與 TPM 都是真的流程。
set -euo pipefail
W=$RUNNER_TEMP/vm
mkdir -p "$W"
cd "$W"
IMAGES=(
  https://cloud-images.ubuntu.com/resolute/current/resolute-server-cloudimg-amd64.img
  https://cloud.debian.org/images/cloud/trixie/latest/debian-13-genericcloud-amd64.qcow2
)
for url in "${IMAGES[@]}"; do
  curl -fsSL --retry 3 -o base.img "$url" && { echo "映像：$url"; break; } || echo "拿不到：$url"
done
[ -s base.img ] || { echo "::error::拿不到任何雲端映像"; exit 1; }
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
  qemu-system-x86_64 -enable-kvm -cpu host -m 2048 -smp 2 \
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
wait_off() { for _ in $(seq 60); do [ -e "/proc/$(cat qemu.pid)" ] || return 0; sleep 2; done; kill "$(cat qemu.pid)"; sleep 2; }
trap 'tail -n 40 serial.log 2>/dev/null || true' EXIT

start_tpm; start_vm; wait_ssh
"${SSH[@]}" sudo cloud-init status --wait >/dev/null || true
"${SSH[@]}" sudo systemd-analyze has-tpm2 || { echo "::error::VM 裡的 TPM 不完整"; exit 1; }
node_home=$(dirname "$(dirname "$(command -v node)")")
tar -C "$node_home" -cf - . | "${SSH[@]}" 'sudo mkdir -p /opt/node && sudo tar -xf - -C /opt/node && for b in node npx npm; do sudo ln -sf /opt/node/bin/$b /usr/local/bin/$b; done'
tar -C "$GITHUB_WORKSPACE" --exclude=.git -cf - . | "${SSH[@]}" 'sudo mkdir -p /home/enil/enil && sudo tar -xf - -C /home/enil/enil && sudo chown -R enil:enil /home/enil/enil'
step boot-wait
step user-setup

echo "== 真的重開機（TPM 不變）"
"${SSH[@]}" sudo systemctl reboot || true
sleep 10; wait_ssh
step boot-wait
step user-after-reboot

echo "== 關機、換一顆新的 TPM、開機"
"${SSH[@]}" sudo systemctl poweroff || true
wait_off
pkill -x swtpm || true
rm -rf tpm
start_tpm; start_vm; wait_ssh
step boot-wait
step user-tpm-swapped
"${SSH[@]}" sudo systemctl poweroff || true
echo "通過：VM（模擬 TPM）"
