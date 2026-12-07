#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Aether Lite Always-On Zero-Patch Watch Daemon (macOS LaunchAgent)
#
# Guarantees:
# 1. NEVER modifies /Applications/Antigravity.app (keeps Google signature intact).
# 2. NEVER touches ~/.gemini/antigravity/conversations/ or any user data.
# 3. Whenever Antigravity is opened directly from Dock/Spotlight without CDP
#    (fresh launch <= 15s old), performs a single graceful handoff to relaunch
#    the unmodified official app with --remote-debugging-port=58321, then
#    attaches `cli.js watch` automatically.
# 4. NEVER interrupts an already-running Antigravity session (> 15s old).
# ==============================================================================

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
COOLDOWN_FILE="/tmp/aether-lite-handoff.ts"
PID_FILE="/tmp/aether-lite-daemon.pid"

mkdir -p "$(dirname "$LOG_FILE")"
echo $$ > "$PID_FILE"

parse_etime_seconds() {
  # macOS ps -o etime= formats: MM:SS, HH:MM:SS, D-HH:MM:SS
  local raw="${1// /}"
  [ -z "$raw" ] && { echo 999999; return; }
  local days=0 rest="$raw"
  if [[ "$rest" == *-* ]]; then
    days="${rest%%-*}"
    rest="${rest#*-}"
  fi
  local p1=0 p2=0 p3=0
  IFS=':' read -r p1 p2 p3 <<< "$rest"
  if [ -z "$p3" ]; then
    echo $(( 10#$days * 86400 + 10#$p1 * 60 + 10#$p2 ))
  else
    echo $(( 10#$days * 86400 + 10#$p1 * 3600 + 10#$p2 * 60 + 10#$p3 ))
  fi
}

get_main_ag_pid() {
  # Match ONLY the main Antigravity Electron browser process (exclude Helpers)
  pgrep -f "^${APP_PATH}/Contents/MacOS/Antigravity" 2>/dev/null | head -n 1 || true
}

ensure_watch_running() {
  if ! pgrep -f "${ROOT_DIR}/cli\.js watch --port ${CDP_PORT}" >/dev/null 2>&1; then
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] [daemon] 启动免改盘 Aether Lite watch (port=${CDP_PORT})..." >> "$LOG_FILE"
    nohup "$NODE_BIN" "${ROOT_DIR}/cli.js" watch --port "${CDP_PORT}" --no-launch >> "$LOG_FILE" 2>&1 &
  fi
}

echo "[$(date '+%Y-%m-%d %H:%M:%S')] [daemon] Aether Lite 自动挂载守护已启动 (PID=$$, port=${CDP_PORT})" >> "$LOG_FILE"

DISABLE_FLAG="${HOME}/Library/Application Support/AntigravityContextMeter/aether-disabled"

while true; do
  # 用户选择「不加载 Aether」（为了使用内置浏览器）：不接管、不重启、不挂载
  # 原因：Antigravity 一旦带 --remote-debugging-port 启动，就会把内置浏览器切到调试端口模式，右侧浏览器面板白屏
  if [ -f "$DISABLE_FLAG" ]; then
    if pgrep -f "${ROOT_DIR}/cli\.js watch" >/dev/null 2>&1; then
      pkill -f "${ROOT_DIR}/cli\.js watch" 2>/dev/null || true
    fi
    sleep 3
    continue
  fi
  AG_PID="$(get_main_ag_pid)"
  if [ -z "$AG_PID" ]; then
    # Antigravity is not running; stop stale watch if lingering
    if pgrep -f "${ROOT_DIR}/cli\.js watch" >/dev/null 2>&1; then
      pkill -f "${ROOT_DIR}/cli\.js watch" 2>/dev/null || true
    fi
    sleep 2
    continue
  fi

  # Case 1: CDP port is active -> just ensure watch is attached
  if curl -fsS --max-time 1 "http://127.0.0.1:${CDP_PORT}/json/version" >/dev/null 2>&1; then
    ensure_watch_running
    sleep 3
    continue
  fi

  # Case 2: Antigravity was launched WITH --remote-debugging-port=58321 and is still warming up
  AG_CMD="$(ps -o command= -p "$AG_PID" 2>/dev/null || true)"
  if [[ "$AG_CMD" == *"--remote-debugging-port=${CDP_PORT}"* ]]; then
    sleep 1
    continue
  fi

  # Case 3: Antigravity was opened directly from Dock/Spotlight WITHOUT CDP port.
  # ONLY hand off if it was JUST launched (<= 15s) so we NEVER interrupt an active conversation!
  ETIME_RAW="$(ps -o etime= -p "$AG_PID" 2>/dev/null || true)"
  AGE_SEC="$(parse_etime_seconds "$ETIME_RAW")"
  NOW_TS="$(date +%s)"
  LAST_TS=0
  [ -f "$COOLDOWN_FILE" ] && LAST_TS="$(cat "$COOLDOWN_FILE" 2>/dev/null || echo 0)"

  if [ "$AGE_SEC" -le 15 ] && [ $(( NOW_TS - LAST_TS )) -ge 25 ]; then
    echo "$NOW_TS" > "$COOLDOWN_FILE"
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] [daemon] 检测到 Antigravity 新启动 (PID=${AG_PID}, ${AGE_SEC}s, 无 CDP)，正在无损切换至免改盘挂载模式..." >> "$LOG_FILE"
    sleep 1
    osascript -e 'tell application "Antigravity" to quit' >/dev/null 2>&1 || true
    for _ in $(seq 1 24); do
      if [ -z "$(get_main_ag_pid)" ]; then break; fi
      sleep 0.5
    done
    if [ -z "$(get_main_ag_pid)" ]; then
      open -a "$APP_PATH" --args "--remote-debugging-port=${CDP_PORT}"
      for _ in $(seq 1 20); do
        if curl -fsS --max-time 1 "http://127.0.0.1:${CDP_PORT}/json/version" >/dev/null 2>&1; then break; fi
        sleep 0.5
      done
      ensure_watch_running
      echo "[$(date '+%Y-%m-%d %H:%M:%S')] [daemon] 免改盘切换与 Aether Lite 挂载完成。" >> "$LOG_FILE"
    fi
  fi

  sleep 2
done
