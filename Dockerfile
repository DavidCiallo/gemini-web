# 一个容器：Xvfb + Chromium + 我们的 OpenAI 兼容服务。
# 登录只能人工做一次：浏览器渲染在容器内的 Xvfb 上，用 noVNC（6080）连进去点。
FROM node:22-bookworm-slim

# 中文字体是必需的：界面和回答都要能正常排版
RUN apt-get update && apt-get install -y --no-install-recommends \
      chromium fonts-noto-cjk xvfb x11vnc novnc websockify \
    && rm -rf /var/lib/apt/lists/*

ENV CHROME_PATH=/usr/bin/chromium \
    GEMINI_PROFILE=/data/profile \
    CDP_PORT=9222 \
    PORT=8095 \
    HOST=0.0.0.0 \
    GEMINI_MODEL=neon \
    HEADLESS=0 \
    CHROME_EXTRA_FLAGS="--no-sandbox --disable-dev-shm-usage" \
    DISPLAY=:0

WORKDIR /app
COPY scripts/gemini_web.mjs /app/gemini_web.mjs
COPY docker/entrypoint.sh /app/entrypoint.sh
RUN chmod +x /app/entrypoint.sh && mkdir -p /data/profile

VOLUME /data
EXPOSE 8095 6080 5900

ENTRYPOINT ["/app/entrypoint.sh"]
