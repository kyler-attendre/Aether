#!/usr/bin/env bash
# Aether 加载开关
#   aether-toggle.sh on      加载 Aether（Antigravity 带调试端口重启；内置浏览器面板会白屏）
#   aether-toggle.sh off     不加载 Aether（Antigravity 普通方式重启；内置浏览器正常）
#   aether-toggle.sh toggle  在两者之间切换
#   aether-toggle.sh status  查看当前状态
# 只做「退出 / 重新打开」官方 Antigravity，不改 app.asar，不碰任何对话数据。
set -euo pipefail
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:${PATH:-}"

AETHER_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$AETHER_DIR/.." && pwd)"
APP_PATH="${ANTIGRAVITY_APP_PATH:-/Applications/Antigravity.app}"
CDP_PORT="${AETHER_CDP_PORT:-58321}"
FLAG="${HOME}/Library/Application Support/AntigravityContextMeter/aether-disabled"
LOG_FILE="${HOME}/Library/Logs/antigravity-aether-lite.log"
NODE_BIN="$(command -v node || echo /opt/homebrew/bin/node)"

main_pid() { pgrep -f "^${APP_PATH}/Contents/MacOS/Antigravity" 2>/dev/null | head -n 1 || true; }
has_port() { local p; p="$(main_pid)"; [ -n "$p" ] && ps -o command= -p "$p" | grep -q -- "--remote-debugging-port="; }

quit_ag() {
  [ -z "$(main_pid)" ] && return 0
  osascript -e 'tell application "Antigravity" to quit' >/dev/null 2>&1 || true
  for _ in $(seq 1 40); do [ -z "$(main_pid)" ] && return 0; sleep 0.5; done
  echo "Antigravity 没能在 20 秒内退出（可能弹出了确认框），已停止切换。" >&2
  exit 1
}

open_ag() {
  for _ in 1 2 3; do
    if open -a "$APP_PATH" ${1:+--args "$1"} 2>/dev/null; then return 0; fi
    sleep 1.5
  done
  return 1
}

status() {
  if [ -f "$FLAG" ]; then echo "off"; else echo "on"; fi
}

do_off() {
  mkdir -p "$(dirname "$FLAG")"; touch "$FLAG"
  pkill -f "${ROOT_DIR}/cli\.js watch" 2>/dev/null || true
  if has_port; then quit_ag; sleep 1; open_ag; fi
  echo "已切换为：不加载 Aether（内置浏览器可用）"
}

do_on() {
  rm -f "$FLAG"
  date +%s > /tmp/aether-lite-handoff.ts 2>/dev/null || true
  if ! has_port; then
    quit_ag; sleep 1
    open_ag "--remote-debugging-port=${CDP_PORT}"
    for _ in $(seq 1 30); do curl -fsS --max-time 1 "http://127.0.0.1:${CDP_PORT}/json/version" >/dev/null 2>&1 && break; sleep 0.5; done
  fi
  if ! pgrep -f "${ROOT_DIR}/cli\.js watch --port ${CDP_PORT}" >/dev/null 2>&1; then
    nohup "$NODE_BIN" "${ROOT_DIR}/cli.js" watch --port "${CDP_PORT}" --no-launch >> "$LOG_FILE" 2>&1 &
  fi
  echo "已切换为：加载 Aether（内置浏览器面板会白屏）"
}

case "${1:-status}" in
  on) do_on ;;
  off) do_off ;;
  toggle) if [ "$(status)" = on ]; then do_off; else do_on; fi ;;
  status) status ;;
  *) echo "用法: $0 on|off|toggle|status" >&2; exit 2 ;;
esac
