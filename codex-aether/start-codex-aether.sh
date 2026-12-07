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
  fi
  if [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

if lsof -ti "tcp:${PORT}" >/dev/null 2>&1; then
  lsof -ti "tcp:${PORT}" | xargs kill -TERM 2>/dev/null || true
  sleep 0.4
fi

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

wait "$HUD_PID"
