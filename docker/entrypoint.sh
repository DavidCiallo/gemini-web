#!/bin/sh
# Xvfb 给 Chromium 一块屏，x11vnc + noVNC 让你能从浏览器里连进去登录 Google。
# 浏览器由这里起、serve 只复用它：登录和服务是同一个实例，不需要交接 profile。
set -e

# 容器重启（而非重建）时 /tmp 里留着上一次的 X 锁，Xvfb 会以为 display 0 被占用直接退出
rm -f /tmp/.X0-lock /tmp/.X11-unix/X0 2>/dev/null || true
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

# 等 CDP 真的就绪再交给 serve：抢在它前面起，serve 会以为没浏览器、自己再起一个来抢同一个 profile
for i in $(seq 1 60); do
  node -e 'fetch("http://127.0.0.1:"+process.env.CDP_PORT+"/json/version").then(()=>process.exit(0)).catch(()=>process.exit(1))' && break
  sleep 1
done

# 没登录时 serve 会退出；VNC 一直开着，登完最多等 30 秒自动接上
while true; do
  node /app/gemini_web.mjs --serve || true
  echo "[entrypoint] serve 退出，30 秒后重试；未登录就到 6080 的 noVNC 里登录" >&2
  sleep 30
done
