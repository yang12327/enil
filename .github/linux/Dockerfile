# 只屬於這個 fork：CI 用的「沒有桌面的 Linux」。有完整的 systemd（以 /sbin/init 啟動），沒有桌面、沒有人登入。
ARG BASE=debian:trixie
FROM ${BASE}
ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8
RUN apt-get update && apt-get install -y --no-install-recommends systemd systemd-sysv dbus libpam-systemd expect jq procps ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && useradd -m -s /bin/bash enil
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
