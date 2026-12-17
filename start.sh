#!/bin/bash
# Starts the Download Manager helper. Leave it running while you download.
cd "$(dirname "$0")" || exit 1
exec python3 -u server/server.py "$@"
