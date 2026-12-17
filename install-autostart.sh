#!/bin/bash
# OPTIONAL: start the helper automatically when you log in to your Mac.
set -e
DIR="$(cd "$(dirname "$0")" && pwd)"
PLIST="$HOME/Library/LaunchAgents/com.local.youtube-download-manager.plist"
mkdir -p "$HOME/Library/LaunchAgents"
cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.local.youtube-download-manager</string>
  <key>ProgramArguments</key><array><string>/usr/bin/python3</string><string>-u</string><string>$DIR/server/server.py</string></array>
  <key>WorkingDirectory</key><string>$DIR</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$DIR/data/helper.log</string>
  <key>StandardErrorPath</key><string>$DIR/data/helper.log</string>
</dict></plist>
PL
mkdir -p "$DIR/data"
launchctl unload "$PLIST" 2>/dev/null || true
launchctl load "$PLIST"
echo "Done. The helper now starts at login. Remove it with ./uninstall-autostart.sh"
