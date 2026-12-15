#!/usr/bin/with-contenv bash
# 微信 Linux 桌面版自启服务（容器 workdash-wechat）。
# 关键点：显示编号是 :0（/tmp/.X11-unix/X0），且必须 --no-sandbox，
# 否则 Electron 在无 SUID 容器里直接 abort。
for _ in $(seq 1 30); do
  [ -e /tmp/.X11-unix/X0 ] && break
  sleep 2
done
mkdir -p /tmp/xdg
chown abc:abc /tmp/xdg
exec s6-setuidgid abc env \
  DISPLAY=:0 HOME=/config XDG_RUNTIME_DIR=/tmp/xdg \
  /opt/wechat/wechat --no-sandbox
