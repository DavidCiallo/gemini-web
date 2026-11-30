#!/bin/sh
# Xvfb 给 Chromium 一块屏，x11vnc + noVNC 让你能从浏览器里连进去登录 Google。
# 浏览器由这里起、serve 只复用它：登录和服务是同一个实例，不需要交接 profile。
set -e

Xvfb :0 -screen 0 1400x1000x24 -nolisten tcp &
sleep 1

x11vnc -display :0 -forever -shared -nopw -rfbport 5900 -quiet &
websockify --web /usr/share/novnc 6080 localhost:5900 &
sleep 1

rm -f "$GEMINI_PROFILE"/SingletonLock "$GEMINI_PROFILE"/SingletonCookie "$GEMINI_PROFILE"/SingletonSocket 2>/dev/null || true
DISPLAY=:0 "$CHROME_PATH" \
  --user-data-dir="$GEMINI_PROFILE" \
  --remote-debugging-port="$CDP_PORT" \
  --no-first-run --no-default-browser-check --window-size=1400,1000 \
  $CHROME_EXTRA_FLAGS https://gemini.google.com/app &

# 没登录时 serve 会退出；VNC 一直开着，登完最多等 30 秒自动接上
while true; do
  node /app/gemini_web.mjs --serve || true
  echo "[entrypoint] serve 退出，30 秒后重试；未登录就到 6080 的 noVNC 里登录" >&2
  sleep 30
done
