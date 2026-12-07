#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
APP_DIR="$SCRIPT_DIR/dist/AntigravityAetherHUD.app"
MACOS_DIR="$APP_DIR/Contents/MacOS"
RES_DIR="$APP_DIR/Contents/Resources"

mkdir -p "$MACOS_DIR" "$RES_DIR"

cat > "$APP_DIR/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>AntigravityAetherHUD</string>
  <key>CFBundleIdentifier</key>
  <string>com.attendre.antigravity-aether-hud</string>
  <key>CFBundleName</key>
  <string>AntigravityAetherHUD</string>
  <key>CFBundleDisplayName</key>
  <string>Antigravity Aether</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
</dict>
</plist>
PLIST

echo "[build] Compiling AetherHUD.swift..."
swiftc -O \
  -target "$(uname -m)-apple-macos13.0" \
  -framework Cocoa \
  -framework WebKit \
  "$SCRIPT_DIR/hud/AetherHUD.swift" \
  -o "$MACOS_DIR/AntigravityAetherHUD"

chmod +x "$MACOS_DIR/AntigravityAetherHUD"
echo "[build] Built $APP_DIR"
