#!/bin/bash
PLIST="$HOME/Library/LaunchAgents/com.local.youtube-download-manager.plist"
launchctl unload "$PLIST" 2>/dev/null || true
rm -f "$PLIST"
echo "Auto-start removed."
