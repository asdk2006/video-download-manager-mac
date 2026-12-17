#!/bin/bash
# Double-click this file to start the helper and open the dashboard in Chrome.
cd "$(dirname "$0")" || exit 1
( sleep 2; open -a "Google Chrome" "http://127.0.0.1:8765" ) &
exec python3 -u server/server.py
