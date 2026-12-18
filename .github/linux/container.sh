#!/usr/bin/env bash
# 只屬於這個 fork：在容器裡跑「沒有桌面的 Linux」情境。用法：container.sh <映像> <user|system|plain>
# 「重開機」是整個容器重新啟動：/run 是 tmpfs，systemd 從頭開機，沒有人登入。
set -euo pipefail
img=$1 kind=$2
tag=enil-ci:$(echo "$img" | tr ':/' '--')
docker build -q -t "$tag" --build-arg BASE="$img" .github/linux >/dev/null
if [ "$kind" = plain ]; then
  cid=$(docker run -d --entrypoint sleep "$tag" infinity)
else
  cid=$(docker run -d --privileged --cgroupns=host -v /sys/fs/cgroup:/sys/fs/cgroup:rw --tmpfs /run --tmpfs /run/lock "$tag")
fi
trap 'docker logs "$cid" 2>&1 | tail -n 30 || true; docker rm -f "$cid" >/dev/null' EXIT
node_home=$(dirname "$(dirname "$(command -v node)")")
docker cp "$node_home" "$cid:/opt/node"
docker exec "$cid" sh -c 'ln -sf /opt/node/bin/node /usr/local/bin/node && ln -sf /opt/node/bin/npx /usr/local/bin/npx && ln -sf /opt/node/bin/npm /usr/local/bin/npm'
tar --exclude=.git -cf - . | docker exec -i "$cid" sh -c 'mkdir -p /home/enil/enil && tar -xf - -C /home/enil/enil && chown -R enil:enil /home/enil/enil'
step() { echo "::group::$1"; docker exec "$cid" bash /home/enil/enil/.github/linux/inside.sh "$1"; echo "::endgroup::"; }
reboot() { echo "== 重開機"; docker restart -t 30 "$cid" >/dev/null; step boot-wait; }

case $kind in
  user) step boot-wait; step user-setup; step user-not-ready; reboot; step user-after-reboot ;;
  system) step boot-wait; step system-setup; reboot; step system-after-reboot ;;
  plain) step plain ;;
esac
echo "通過：$img $kind"
