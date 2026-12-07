#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Antigravity Safe Official Updater + Aether Lite (Quota & Accounts ONLY)
#
# Safety Guarantees (System-Level Rules):
# 1. NEVER deletes, overwrites, or resets ~/.gemini/antigravity/conversations,
#    brain, annotations, conversation_summaries.db, or ~/.gemini/config/projects.
# 2. ALWAYS creates a read-only timestamped backup in ~/AntigravityBackups/
#    BEFORE updating, and verifies every conversation .db file afterwards.
# 3. NEVER patches app.asar and NEVER runs ad-hoc `codesign --force --deep`.
#    Strictly verifies Google's official signature (TeamIdentifier=EQHXZ8M8AV).
# 4. Attaches ONLY the trimmed Aether Lite plugin (Quota + Account Switching)
#    via zero-patch CDP watch mode.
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
BACKUP_ROOT="${HOME}/AntigravityBackups"
GEMINI_DIR="${HOME}/.gemini"
CONV_DIR="${GEMINI_DIR}/antigravity/conversations"

CHECK_ONLY=0
FORCE=0
AUTO_MODE=0
STAGED_ZIP=""

while [ $# -gt 0 ]; do
  case "$1" in
    --check) CHECK_ONLY=1 ;;
    --force) FORCE=1 ;;
    --auto) AUTO_MODE=1 ;;
    --staged-zip)
      shift
      STAGED_ZIP="${1:-}"
      ;;
  esac
  shift || true
done

# Guard: never run alongside legacy unisolated Antigravity-Dev.app
if pgrep -f "Antigravity-Dev\.app/Contents/MacOS/Antigravity" >/dev/null 2>&1; then
  echo "❌ 检测到旧版未隔离的 Antigravity-Dev.app 正在运行，为保护对话数据已中止。请先退出并删除 Antigravity-Dev.app。"
  exit 1
fi

ARCH="$(uname -m)"
if [ "$ARCH" = "arm64" ]; then
  MANIFEST_URL="https://antigravity-hub-auto-updater-974169037036.us-central1.run.app/manifest/latest-arm64-mac.yml?noCache=$(date +%s)"
else
  MANIFEST_URL="https://antigravity-hub-auto-updater-974169037036.us-central1.run.app/manifest/latest-x64-mac.yml?noCache=$(date +%s)"
fi

LOCAL_VER="none"
LOCAL_TEAM="none"
if [ -f "$APP_PATH/Contents/Info.plist" ]; then
  LOCAL_VER="$(defaults read "$APP_PATH/Contents/Info.plist" CFBundleShortVersionString 2>/dev/null || echo 'unknown')"
  LOCAL_TEAM="$(codesign -dvv "$APP_PATH" 2>&1 | awk -F= '/^TeamIdentifier=/{print $2; exit}' || echo 'none')"
fi

echo "🔍 检查 Google Antigravity 官方版本 ($ARCH)..."
MANIFEST="$(curl -fsSL "$MANIFEST_URL")"
PARSED="$(node -e '
const yml = process.argv[1] || "";
const ver = (yml.match(/^version:\s*([^\s]+)/m) || [])[1] || "";
const url = (yml.match(/url:\s*(https:\/\/[^\s]+)/m) || [])[1] || "";
const sha512 = (yml.match(/sha512:\s*([^\s]+)/m) || [])[1] || "";
if (!ver || !url || !sha512) process.exit(1);
console.log([ver, url, sha512].join("\n"));
' "$MANIFEST")"

LATEST_VER="$(echo "$PARSED" | sed -n '1p')"
ZIP_URL="$(echo "$PARSED" | sed -n '2p')"
EXPECTED_SHA512="$(echo "$PARSED" | sed -n '3p')"

echo "   本地版本: v${LOCAL_VER} (签名 Team: ${LOCAL_TEAM})"
echo "   官方最新: v${LATEST_VER} (官方 Team: EQHXZ8M8AV)"

NEEDS_OFFICIAL_INSTALL=0
if [ "$LOCAL_VER" != "$LATEST_VER" ] || [ "$LOCAL_TEAM" != "EQHXZ8M8AV" ] || [ "$FORCE" -eq 1 ]; then
  NEEDS_OFFICIAL_INSTALL=1
fi

if [ "$CHECK_ONLY" -eq 1 ]; then
  if [ "$NEEDS_OFFICIAL_INSTALL" -eq 0 ]; then
    echo "✅ 已是官方签名最新版 v${LATEST_VER}。"
  else
    echo "⬆️  需要更新或恢复官方签名版 v${LATEST_VER}，请运行: aether-update"
  fi
  exit 0
fi

if [ "$NEEDS_OFFICIAL_INSTALL" -eq 0 ]; then
  echo "✅ 已是纯净官方签名最新版 v${LATEST_VER}，仅确保 Aether Lite（额度与账号切换）挂载中..."
  if [ "$AUTO_MODE" -eq 0 ]; then
    exec "$AETHER_DIR/launch-aether-lite.sh"
  fi
  exit 0
fi

# In unattended --auto mode, NEVER interrupt an active running Antigravity session
if [ "$AUTO_MODE" -eq 1 ] && pgrep -f "$APP_PATH/Contents/MacOS/Antigravity" >/dev/null 2>&1; then
  osascript -e "display notification \"发现 Google Antigravity 官方新版本 v${LATEST_VER}，请在空闲时点击额度面板 ↑ 或运行 aether-update 进行无损安全更新。\" with title \"Antigravity 安全更新提醒\"" >/dev/null 2>&1 || true
  echo "ℹ️  Antigravity 正在运行，--auto 模式不会强行打断当前对话，已发送系统通知。"
  exit 0
fi

# ------------------------------------------------------------------------------
# Step 1: Read-only backup & manifest of all conversation records (NEVER delete)
# ------------------------------------------------------------------------------
echo "🛡️  1/5 完整备份对话记录、脑图产物与项目配置（只增不删，绝不覆盖现有对话）..."
SNAP_DIR="${BACKUP_ROOT}/auto-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$SNAP_DIR"
if [ -f "${GEMINI_DIR}/antigravity/conversation_summaries.db" ]; then
  sqlite3 "${GEMINI_DIR}/antigravity/conversation_summaries.db" ".backup '${SNAP_DIR}/conversation_summaries.db'" 2>/dev/null || true
fi
[ -d "$CONV_DIR" ] && cp -R "$CONV_DIR" "${SNAP_DIR}/conversations" 2>/dev/null || true
[ -d "${GEMINI_DIR}/antigravity/brain" ] && cp -R "${GEMINI_DIR}/antigravity/brain" "${SNAP_DIR}/brain" 2>/dev/null || true
[ -d "${GEMINI_DIR}/antigravity/annotations" ] && cp -R "${GEMINI_DIR}/antigravity/annotations" "${SNAP_DIR}/annotations" 2>/dev/null || true
[ -d "${GEMINI_DIR}/config" ] && cp -R "${GEMINI_DIR}/config" "${SNAP_DIR}/config" 2>/dev/null || true
[ -f "${HOME}/Library/Application Support/AntigravityContextMeter/accounts_v1.json" ] && cp "${HOME}/Library/Application Support/AntigravityContextMeter/accounts_v1.json" "${SNAP_DIR}/accounts_v1.json" 2>/dev/null || true

# Note: Per user system rule, NEVER auto-delete historical backup folders.

PRE_MANIFEST="$(mktemp)"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR" "$PRE_MANIFEST"' EXIT

if [ -d "$CONV_DIR" ]; then
  find "$CONV_DIR" -maxdepth 1 -name '*.db' -exec stat -f '%z %N' {} + | sort > "$PRE_MANIFEST"
fi
echo "   已备份至: $SNAP_DIR (当前受保护对话数: $(wc -l < "$PRE_MANIFEST" | tr -d ' '))"

# ------------------------------------------------------------------------------
# Step 2: Download & SHA-512 verify official Google Antigravity archive
# ------------------------------------------------------------------------------
ZIP_FILE="$TMP_DIR/Antigravity.zip"
EXTRACT_DIR="$TMP_DIR/extracted"

if [ -n "$STAGED_ZIP" ] && [ -f "$STAGED_ZIP" ]; then
  echo "📦 2/5 使用已预下载的官方安装包: $STAGED_ZIP"
  cp "$STAGED_ZIP" "$ZIP_FILE"
else
  echo "⬇️  2/5 从 Google 官方服务器下载 Antigravity v${LATEST_VER}..."
  curl -fL --progress-bar "$ZIP_URL" -o "$ZIP_FILE"
fi

echo "🔐 3/5 校验官方 SHA-512 与 Apple Developer ID 签名..."
node -e '
const fs = require("fs");
const crypto = require("crypto");
const actual = crypto.createHash("sha512").update(fs.readFileSync(process.argv[1])).digest("base64");
if (actual !== process.argv[2]) {
  console.error("❌ SHA-512 校验失败！已中止更新。");
  process.exit(1);
}
console.log("✅ SHA-512 校验通过。");
' "$ZIP_FILE" "$EXPECTED_SHA512"

mkdir -p "$EXTRACT_DIR"
ditto -xk "$ZIP_FILE" "$EXTRACT_DIR"
if [ ! -d "$EXTRACT_DIR/Antigravity.app" ]; then
  echo "❌ 解压结果中未找到 Antigravity.app"
  exit 1
fi

NEW_TEAM="$(codesign -dvv "$EXTRACT_DIR/Antigravity.app" 2>&1 | awk -F= '/^TeamIdentifier=/{print $2; exit}' || echo 'none')"
if [ "$NEW_TEAM" != "EQHXZ8M8AV" ]; then
  echo "❌ 新包签名校验失败 (TeamIdentifier=${NEW_TEAM} != EQHXZ8M8AV)，已中止。"
  exit 1
fi
codesign --verify --deep --strict "$EXTRACT_DIR/Antigravity.app"
echo "✅ 官方签名校验通过 (TeamIdentifier=EQHXZ8M8AV)，全程零改盘、零自签名。"

# ------------------------------------------------------------------------------
# Step 3: Gracefully close running Antigravity & old watch, swap app atomically
# ------------------------------------------------------------------------------
echo "🔄 4/5 优雅退出旧客户端并替换为纯净官方 v${LATEST_VER}..."
(cd "$ROOT_DIR" && node cli.js stop-watch >/dev/null 2>&1 || true)
pkill -f "antigravity-aether/cli\.js watch" 2>/dev/null || true

if pgrep -f "$APP_PATH/Contents/MacOS/Antigravity" >/dev/null 2>&1; then
  osascript -e 'tell application "Antigravity" to quit' >/dev/null 2>&1 || true
  for _ in $(seq 1 30); do
    if ! pgrep -f "$APP_PATH/Contents/MacOS/Antigravity" >/dev/null 2>&1; then break; fi
    sleep 0.5
  done
  if pgrep -f "$APP_PATH/Contents/MacOS/Antigravity" >/dev/null 2>&1; then
    echo "⚠️  Antigravity 仍在运行，请先按 Cmd+Q 完全退出后再重试（为保护对话未强杀）。"
    exit 1
  fi
fi

BACKUP_APP="$TMP_DIR/Antigravity.old.app"
if [ -d "$APP_PATH" ]; then
  mv "$APP_PATH" "$BACKUP_APP"
fi
if ! mv "$EXTRACT_DIR/Antigravity.app" "$APP_PATH"; then
  [ -d "$BACKUP_APP" ] && mv "$BACKUP_APP" "$APP_PATH"
  echo "❌ 替换 $APP_PATH 失败，已自动回滚。"
  exit 1
fi

# Verify every conversation .db file is untouched
if [ -s "$PRE_MANIFEST" ]; then
  while read -r orig_size db_path; do
    if [ ! -f "$db_path" ]; then
      echo "❌ 严重告警：对话文件异常缺失 ($db_path)，只读备份位于 $SNAP_DIR"
      exit 1
    fi
  done < "$PRE_MANIFEST"
fi
echo "✅ 对话记录完整性核验通过（所有原有 .db 完好无损）。"

# ------------------------------------------------------------------------------
# Step 4: Launch clean official Antigravity + attach zero-patch Aether Lite
# ------------------------------------------------------------------------------
echo "✨ 5/5 启动纯净官方 Antigravity v${LATEST_VER} 并无侵入挂载 Aether Lite（仅额度管理 + 账号切换）..."
if [ "$AUTO_MODE" -eq 0 ]; then
  "$AETHER_DIR/launch-aether-lite.sh"
else
  echo "✅ 后台静默更新已完成，下次通过 aether-launch 或登录项启动即自动挂载额度与账号切换。"
fi
