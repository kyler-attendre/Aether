#!/usr/bin/env bash
set -euo pipefail

export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:${PATH:-}"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
NODE_BIN="$(command -v node)"
HUD_APP="$SCRIPT_DIR/dist/AntigravityAetherHUD.app"
HUD_BIN="$HUD_APP/Contents/MacOS/AntigravityAetherHUD"
STATE_URL="http://127.0.0.1:58326/api/state"
SERVER_PID=""
HUD_PID=""

cleanup() {
  if [[ -n "$HUD_PID" ]]; then
    kill "$HUD_PID" 2>/dev/null || true
    wait "$HUD_PID" 2>/dev/null || true
  fi
  if [[ -n "$SERVER_PID" ]]; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if [[ ! -x "$HUD_BIN" ]]; then
  echo "[hud] Build the app first with ./aether-hud/build-hud.sh" >&2
  exit 1
fi

if lsof -nP -iTCP:58326 -sTCP:LISTEN >/dev/null 2>&1; then
  echo "[hud] Port 58326 is already in use" >&2
  exit 1
fi

# Wait for this specific child to bind, then verify its state endpoint.
"$NODE_BIN" "$SCRIPT_DIR/server.js" &
SERVER_PID=$!
READY=false
for _ in {1..40}; do
  kill -0 "$SERVER_PID" 2>/dev/null || break
  if lsof -a -p "$SERVER_PID" -nP -iTCP:58326 -sTCP:LISTEN >/dev/null 2>&1 &&
     curl --noproxy 127.0.0.1 -fsS --max-time 2 "$STATE_URL" >/dev/null; then
    READY=true
    break
  fi
  sleep 0.25
done
if [[ "$READY" == false ]]; then
  echo "[hud] State endpoint is unavailable" >&2
  exit 1
fi

"$HUD_BIN" &
HUD_PID=$!
# 任一进程退出就整体退出，由 launchd 重新拉起；否则服务崩溃后 HUD 会一直连不上
while kill -0 "$HUD_PID" 2>/dev/null && kill -0 "$SERVER_PID" 2>/dev/null; do
  sleep 2
done
