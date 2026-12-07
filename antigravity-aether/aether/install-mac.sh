#!/usr/bin/env bash
set -euo pipefail
# Legacy asar-patching installer disabled by system rule (protects Google signature & conversation data).
# Redirects to zero-patch official launcher.
SOURCE_PATH="${BASH_SOURCE[0]}"
while [ -L "$SOURCE_PATH" ]; do
  LINK_DIR="$(cd -P "$(dirname "$SOURCE_PATH")" && pwd)"
  SOURCE_PATH="$(readlink "$SOURCE_PATH")"
  [[ "$SOURCE_PATH" != /* ]] && SOURCE_PATH="$LINK_DIR/$SOURCE_PATH"
done
AETHER_DIR="$(cd -P "$(dirname "$SOURCE_PATH")" && pwd)"
exec "$AETHER_DIR/launch-aether-lite.sh" "$@"
