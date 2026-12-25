#!/bin/bash
# MiniDeck setup.
#   ./install.sh build      compile and sign mini-hid, compile the helpers
#   ./install.sh install    build, install npm deps, register and start the login agent
#   ./install.sh restart    restart the agent
#   ./install.sh uninstall  stop and remove the agent (config and actions stay)
#
# Signing: set MINIDECK_SIGN_IDENTITY to a code signing certificate name (a
# self-signed one from Keychain Access works). macOS then keeps permissions
# granted to mini-hid across rebuilds. Without it, mini-hid is signed ad hoc and
# every rebuild needs permissions granted again.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
LABEL="com.oginiaux.minideck"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
BIN="$ROOT/build/mini-hid"
NODE="${MINIDECK_NODE:-/opt/homebrew/bin/node}"
LOG="$HOME/Library/Logs/minideck.log"
DOMAIN="gui/$(id -u)"

build() {
  mkdir -p "$ROOT/build"
  swiftc -O "$ROOT/native/mini-hid.swift" -o "$BIN"
  local identity="${MINIDECK_SIGN_IDENTITY:-}"
  if [ -n "$identity" ]; then
    codesign --force --sign "$identity" --identifier "$LABEL.mini-hid" "$BIN"
  else
    codesign --force --sign - --identifier "$LABEL.mini-hid" "$BIN"
  fi
  swiftc -O "$ROOT/native/claude-allow.swift" -o "$ROOT/build/claude-allow"
  swiftc -O "$ROOT/native/app-info.swift" -o "$ROOT/build/app-info"
  swiftc -O "$ROOT/native/slack-sidebar.swift" -o "$ROOT/build/slack-sidebar"
  echo "built $BIN, claude-allow, app-info and slack-sidebar"
}

install_agent() {
  build
  (cd "$ROOT" && npm install --omit=dev --no-audit --no-fund >/dev/null)
  mkdir -p "$(dirname "$PLIST")"
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$BIN</string>
    <string>$NODE</string>
    <string>$ROOT/host/main.mjs</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
EOF
  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
  launchctl bootstrap "$DOMAIN" "$PLIST"
  echo "agent started, UI on http://127.0.0.1:7357, log $LOG"
}

case "${1:-install}" in
  build) build ;;
  install) install_agent ;;
  restart) launchctl kickstart -k "$DOMAIN/$LABEL" ;;
  uninstall)
    launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
    rm -f "$PLIST"
    echo "agent removed"
    ;;
  *) echo "usage: $0 build|install|restart|uninstall" >&2; exit 2 ;;
esac
