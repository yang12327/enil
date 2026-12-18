#!/usr/bin/env bash
# 只屬於這個 fork：直接在 runner 上跑（runner 本身就是開著 systemd、沒有桌面的 Linux）。用法：host.sh <步驟…>
set -euo pipefail
sudo apt-get install -y -q --no-install-recommends expect jq acl >/dev/null
id enil >/dev/null 2>&1 || sudo useradd -m -s /bin/bash enil
for b in node npx npm; do sudo ln -sf "$(command -v $b)" /usr/local/bin/$b; done
# runner 的 node 在 /opt/hostedtoolcache，別的帳號要讀得到
sudo chmod -R o+rX "$(dirname "$(dirname "$(readlink -f "$(command -v node)")")")"
sudo mkdir -p /home/enil/enil
tar --exclude=.git -cf - . | sudo tar -xf - -C /home/enil/enil
sudo chown -R enil:enil /home/enil/enil
for s in "$@"; do echo "::group::$s"; sudo bash /home/enil/enil/.github/linux/inside.sh "$s"; echo "::endgroup::"; done
echo "通過：$*"
