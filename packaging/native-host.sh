#!/bin/sh
# Chrome "native messaging" host for YouTube Download Manager.
# The extension calls this when Download is clicked and the app is closed.
# It does one thing: open the app quietly in the background. It takes no input from the message.

# Read the request (4-byte length + JSON) so Chrome can finish writing it. Its content is ignored.
len=$(dd bs=1 count=4 2>/dev/null | od -An -tu4 | tr -d ' ')
case "$len" in
  ''|*[!0-9]*) ;;
  *) [ "$len" -le 4096 ] && dd bs=1 count="$len" >/dev/null 2>&1 ;;
esac

# Contents/Resources/native-host.sh -> the .app
APP="$(cd "$(dirname "$0")/../.." && pwd)"
if ! /usr/bin/pgrep -x YouTubeDownloadManager >/dev/null 2>&1; then
  /usr/bin/open -g "$APP" --args --background >/dev/null 2>&1
fi

# Reply: little-endian length (11) + {"ok":true}
printf '\013\000\000\000{"ok":true}'
