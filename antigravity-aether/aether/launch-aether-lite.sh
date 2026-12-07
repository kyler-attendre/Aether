#!/usr/bin/env bash
set -euo pipefail

# Zero-patch launcher for official Google-signed Antigravity + Aether Lite
# (Quota Management + Account Switching ONLY, via CDP watch mode)

SOURCE_PATH="${BASH_SOURCE[0]}"
while [ -L "$SOURCE_PATH" ]; do
  LINK_DIR="$(cd -P "$(dirname "$SOURCE_PATH")" && pwd)"
  SOURCE_PATH="$(readlink "$SOURCE_PATH")"
  [[ "$SOURCE_PATH" != /* ]] && SOURCE_PATH="$LINK_DIR/$SOURCE_PATH"
done
AETHER_DIR="$(cd -P "$(dirname "$SOURCE_PATH")" && pwd)"
ROOT_DIR="$(cd "$AETHER_DIR/.." && pwd)"
APP_PATH="${ANTIGRAVITY_APP_PATH:-/Applications/Antigravity.app}"
CDP_PORT="${AETHER_CDP_PORT:-58321}"
LOG_FILE="${HOME}/Library/Logs/antigravity-aether-lite.log"
NODE_BIN="$(command -v node || echo /opt/homebrew/bin/node)"

mkdir -p "$(dirname "$LOG_FILE")"
date +%s > /tmp/aether-lite-handoff.ts 2>/dev/null || true

# Ensure clean official Antigravity is launched with CDP port if not already listening
if ! curl -fsS "http://127.0.0.1:${CDP_PORT}/json/version" >/dev/null 2>&1; then
  if pgrep -f "$APP_PATH/Contents/MacOS/Antigravity" >/dev/null 2>&1; then
    echo "ℹ️  检测到 Antigravity 已在无调试端口状态下运行，正在优雅重启以启用免改盘额度/切号挂载..."
    osascript -e 'tell application "Antigravity" to quit' >/dev/null 2>&1 || true
    for _ in $(seq 1 24); do
      if ! pgrep -f "$APP_PATH/Contents/MacOS/Antigravity" >/dev/null 2>&1; then break; fi
      sleep 0.5
    done
  fi
  open -a "$APP_PATH" --args "--remote-debugging-port=${CDP_PORT}"
  for _ in $(seq 1 20); do
    if curl -fsS "http://127.0.0.1:${CDP_PORT}/json/version" >/dev/null 2>&1; then break; fi
    sleep 0.5
  done
fi

# Stop any stale watch process and start fresh zero-patch watch daemon
(cd "$ROOT_DIR" && "$NODE_BIN" cli.js stop-watch >/dev/null 2>&1 || true)
pkill -f "antigravity-aether/cli\.js watch" 2>/dev/null || true

nohup "$NODE_BIN" "${ROOT_DIR}/cli.js" watch --port "${CDP_PORT}" >> "$LOG_FILE" 2>&1 &
echo "✅ 官方纯净版 Antigravity 已就绪，Aether Lite（仅额度管理 + 账号切换）已在后台免改盘挂载（日志: $LOG_FILE）。"
