#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Clean stale/ghost project & conversation caches while Antigravity is stopped.
# Safety guarantees:
# - NEVER touches, deletes, or overwrites any live file in
#   ~/.gemini/antigravity/conversations/ or ~/.gemini/antigravity/brain/.
# - Always creates a read-only backup in ~/AntigravityBackups/ first.
# - Only removes summary/cache entries whose conversation .db does not exist.
# ==============================================================================

SOURCE_PATH="${BASH_SOURCE[0]}"
while [ -L "$SOURCE_PATH" ]; do
  LINK_DIR="$(cd -P "$(dirname "$SOURCE_PATH")" && pwd)"
  SOURCE_PATH="$(readlink "$SOURCE_PATH")"
  [[ "$SOURCE_PATH" != /* ]] && SOURCE_PATH="$LINK_DIR/$SOURCE_PATH"
done
AETHER_DIR="$(cd -P "$(dirname "$SOURCE_PATH")" && pwd)"

APP_PATH="${ANTIGRAVITY_APP_PATH:-/Applications/Antigravity.app}"
GEMINI_DIR="${HOME}/.gemini/antigravity"
CONV_DIR="${GEMINI_DIR}/conversations"
SUMM_DB="${GEMINI_DIR}/conversation_summaries.db"
PROTO_CACHE="${GEMINI_DIR}/agyhub_summaries_proto.pb"
APP_STORAGE="${HOME}/Library/Application Support/Antigravity/app_storage.json"
BACKUP_DIR="${HOME}/AntigravityBackups/pre-ghost-clean-$(date +%Y%m%d-%H%M%S)"

echo "🛡️  1/4 备份当前所有对话与缓存至: ${BACKUP_DIR}"
mkdir -p "$BACKUP_DIR"
[ -d "$CONV_DIR" ] && cp -R "$CONV_DIR" "${BACKUP_DIR}/conversations" 2>/dev/null || true
[ -f "$SUMM_DB" ] && sqlite3 "$SUMM_DB" ".backup '${BACKUP_DIR}/conversation_summaries.db'" 2>/dev/null || true
[ -f "$PROTO_CACHE" ] && cp "$PROTO_CACHE" "${BACKUP_DIR}/agyhub_summaries_proto.pb" 2>/dev/null || true
[ -f "$APP_STORAGE" ] && cp "$APP_STORAGE" "${BACKUP_DIR}/app_storage.json" 2>/dev/null || true

echo "🔄 2/4 优雅退出 Antigravity，确保 language_server 释放内存旧缓存..."
if pgrep -f "$APP_PATH/Contents/MacOS/Antigravity" >/dev/null 2>&1; then
  osascript -e 'tell application "Antigravity" to quit' >/dev/null 2>&1 || true
  for _ in $(seq 1 30); do
    if ! pgrep -f "$APP_PATH/Contents/MacOS/Antigravity" >/dev/null 2>&1; then break; fi
    sleep 0.5
  done
  if pgrep -f "$APP_PATH/Contents/MacOS/Antigravity" >/dev/null 2>&1; then
    echo "⚠️  Antigravity 尚未退出，请先按 Cmd+Q 退出后再运行本命令。"
    exit 1
  fi
fi

# Wait briefly for language_server to finish clean shutdown
for _ in $(seq 1 15); do
  if ! pgrep -f "$APP_PATH/Contents/Resources/bin/language_server" >/dev/null 2>&1; then break; fi
  sleep 0.3
done

echo "🧹 3/4 仅清理已无 .db 实体的失效项目/幽灵索引（绝不碰任何真实对话）..."
python3 - <<'PY'
import os, json, sqlite3, shutil

home = os.path.expanduser("~")
gemini_dir = os.path.join(home, ".gemini", "antigravity")
conv_dir = os.path.join(gemini_dir, "conversations")
summ_db = os.path.join(gemini_dir, "conversation_summaries.db")
proto_cache = os.path.join(gemini_dir, "agyhub_summaries_proto.pb")
proj_dir = os.path.join(home, ".gemini", "config", "projects")
app_storage = os.path.join(home, "Library", "Application Support", "Antigravity", "app_storage.json")

live_dbs = {f[:-3] for f in os.listdir(conv_dir) if f.endswith(".db")} if os.path.isdir(conv_dir) else set()
print(f"   受保护真实对话 ({len(live_dbs)} 个):", sorted(live_dbs))

if os.path.exists(summ_db):
    conn = sqlite3.connect(summ_db)
    cur = conn.cursor()
    all_rows = cur.execute("SELECT conversation_id FROM conversation_summaries").fetchall()
    orphans = [r[0] for r in all_rows if r[0] not in live_dbs]
    for cid in orphans:
        cur.execute("DELETE FROM conversation_summaries WHERE conversation_id = ?", (cid,))
        cur.execute("DELETE FROM conversation_parents WHERE conversation_id = ?", (cid,))
    conn.commit()
    remaining = cur.execute("SELECT conversation_id, title, project_id FROM conversation_summaries").fetchall()
    conn.close()
    print(f"   已清理 {len(orphans)} 条失效幽灵索引，保留 {len(remaining)} 条真实对话索引。")

# Remove stale protobuf cache so language_server rebuilds cleanly from live .db files
if os.path.exists(proto_cache):
    os.remove(proto_cache)
    print("   已重置旧版 agyhub_summaries_proto.pb 缓存（已提前备份），启动后将按真实对话自动重建。")

# Clean stale deleted project/pin IDs from app_storage.json
valid_projects = set()
if os.path.isdir(proj_dir):
    for f in os.listdir(proj_dir):
        if f.endswith(".json"):
            valid_projects.add(f[:-5])

if os.path.exists(app_storage):
    with open(app_storage, "r", encoding="utf-8") as fh:
        data = json.load(fh)
    changed = False
    for key in ("projectsOrder", "sidebar_collapsed_sections"):
        if key in data:
            try:
                arr = json.loads(data[key])
                if isinstance(arr, list):
                    filtered = [x for x in arr if x in valid_projects]
                    if filtered != arr:
                        data[key] = json.dumps(filtered)
                        changed = True
            except Exception:
                pass
    if "pinned_conversations_order" in data:
        try:
            arr = json.loads(data["pinned_conversations_order"])
            if isinstance(arr, list):
                filtered = [x for x in arr if x in live_dbs]
                if filtered != arr:
                    data["pinned_conversations_order"] = json.dumps(filtered)
                    changed = True
        except Exception:
            pass
    if "lastCreatedProjectId" in data and data["lastCreatedProjectId"] not in valid_projects:
        del data["lastCreatedProjectId"]
        changed = True
    if changed:
        tmp = app_storage + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(data, fh, indent=2, ensure_ascii=False)
        os.replace(tmp, app_storage)
        print("   已同步清理 app_storage.json 中已删除项目的残留引用。")
PY

echo "✨ 4/4 重新启动纯净官方 Antigravity 并挂载 Aether Lite（额度与账号切换）..."
"$AETHER_DIR/launch-aether-lite.sh"
