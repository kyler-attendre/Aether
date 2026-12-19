#!/usr/bin/env bash
set -euo pipefail

export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:${PATH:-}"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
NODE_BIN="$(command -v node || echo /opt/homebrew/bin/node)"
HUD_BIN="$SCRIPT_DIR/dist/CodexAetherHUD.app/Contents/MacOS/CodexAetherHUD"
PORT="${CODEX_AETHER_PORT:-58325}"

SERVER_PID=""
HUD_PID=""
cleanup() {
  if [ -n "$HUD_PID" ] && kill -0 "$HUD_PID" 2>/dev/null; then
    kill "$HUD_PID" 2>/dev/null || true
    wait "$HUD_PID" 2>/dev/null || true
  fi
  if [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# 只接管自己残留的服务；端口被其他程序占用时报错退出，不能结束别人的进程
for pid in $(lsof -nP -ti "tcp:${PORT}" -sTCP:LISTEN 2>/dev/null || true); do
  if [[ "$(ps -o command= -p "$pid" 2>/dev/null)" != *"$SCRIPT_DIR/server.js"* ]]; then
    echo "[CodexAether] Port $PORT is in use by another program (pid $pid)" >&2
    exit 1
  fi
  kill -TERM "$pid" 2>/dev/null || true
  for _ in {1..80}; do kill -0 "$pid" 2>/dev/null || break; sleep 0.25; done
done

"$NODE_BIN" "$SCRIPT_DIR/server.js" &
SERVER_PID=$!

for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:${PORT}/api/state" >/dev/null 2>&1; then
    break
  fi
  sleep 0.25
done

"$HUD_BIN" &
HUD_PID=$!

# 任一进程退出就整体退出，由 launchd 重新拉起；否则服务崩溃后 HUD 会一直连不上
while kill -0 "$HUD_PID" 2>/dev/null && kill -0 "$SERVER_PID" 2>/dev/null; do
  sleep 2
done
