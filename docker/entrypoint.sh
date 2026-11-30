#!/bin/sh
# Xvfb 给 Chromium 一块屏，x11vnc + noVNC 让你能从浏览器里连进去登录 Google。
set -e

Xvfb :0 -screen 0 1400x1000x24 -nolisten tcp &
sleep 1

x11vnc -display :0 -forever -shared -nopw -rfbport 5900 -quiet &
websockify --web /usr/share/novnc 6080 localhost:5900 &

exec node /app/gemini_web.mjs --serve
