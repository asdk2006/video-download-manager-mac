#!/bin/bash
# Builds "YouTube Download Manager.app" (universal: Intel + Apple Silicon) and a .dmg installer.
#
#   ./packaging/build-app.sh
#
# Needs a Mac with Xcode or the Command Line Tools (for swiftc) and an internet connection.
# Output: dist/YouTube Download Manager.app and dist/YouTube-Download-Manager.dmg
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$PWD"

APP_NAME="YouTube Download Manager"
VERSION="$(python3 -c "import re;print(re.search(r'APP_VERSION = \"([^\"]+)\"', open('server/server.py').read()).group(1))")"
B="$ROOT/build"
APP="$ROOT/dist/$APP_NAME.app"
DMG="$ROOT/dist/YouTube-Download-Manager.dmg"
step() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }

mkdir -p "$B" "$ROOT/dist"

# ---------------------------------------------------------------- 1. freeze the helper
step "1/8 Freezing the helper (PyInstaller)"
if [ ! -x "$B/venv/bin/pyinstaller" ]; then
  python3 -m venv "$B/venv"
  "$B/venv/bin/pip" install --quiet --upgrade pip
  "$B/venv/bin/pip" install --quiet pyinstaller
fi
rm -rf "$B/helper-dist" "$B/helper-work"
if ! "$B/venv/bin/pyinstaller" --noconfirm --clean --onedir --name ytdm-helper --target-arch universal2 \
      --distpath "$B/helper-dist" --workpath "$B/helper-work" --specpath "$B" server/server.py >"$B/pyinstaller.log" 2>&1; then
  echo "universal2 freeze failed; building for this Mac's chip only (see $B/pyinstaller.log)"
  rm -rf "$B/helper-dist" "$B/helper-work"
  "$B/venv/bin/pyinstaller" --noconfirm --clean --onedir --name ytdm-helper \
      --distpath "$B/helper-dist" --workpath "$B/helper-work" --specpath "$B" server/server.py >>"$B/pyinstaller.log" 2>&1
fi
echo "helper architectures: $(lipo -archs "$B/helper-dist/ytdm-helper/ytdm-helper")"

# ---------------------------------------------------------------- 2. ffmpeg for both chips
step "2/8 ffmpeg for Apple Silicon and Intel (from the imageio-ffmpeg PyPI package)"
mkdir -p "$B/ffmpeg"
fetch_ffmpeg() {   # <pip platform> <our arch name>
  local plat="$1" arch="$2" out="$B/ffmpeg/ffmpeg-$2"
  if [ -x "$out" ]; then echo "have ffmpeg-$arch"; return; fi
  local wd; wd="$(mktemp -d)"
  "$B/venv/bin/pip" download imageio-ffmpeg==0.6.0 --no-deps --only-binary=:all: --platform "$plat" -d "$wd" --quiet
  unzip -q -j "$wd"/*.whl 'imageio_ffmpeg/binaries/ffmpeg-*' -d "$wd/bin"
  cp "$wd"/bin/ffmpeg-* "$out"; chmod +x "$out"; rm -rf "$wd"
  echo "ffmpeg-$arch: $(lipo -archs "$out")"
}
fetch_ffmpeg macosx_11_0_arm64 arm64
fetch_ffmpeg macosx_10_9_x86_64 x86_64

# ---------------------------------------------------------------- 3. yt-dlp
step "3/8 yt-dlp (official universal macOS build)"
YTDLP_DIST="$B/yt-dlp-dist"
if [ -d "$ROOT/bin/yt-dlp-dist" ]; then
  YTDLP_DIST="$ROOT/bin/yt-dlp-dist"
elif [ ! -d "$YTDLP_DIST" ]; then
  wd="$(mktemp -d)"
  curl -fsSL -o "$wd/y.zip" https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_macos.zip
  unzip -q "$wd/y.zip" -d "$YTDLP_DIST"; chmod +x "$YTDLP_DIST/yt-dlp_macos"; rm -rf "$wd"
fi
echo "using $YTDLP_DIST ($(lipo -archs "$YTDLP_DIST/yt-dlp_macos"))"

# ---------------------------------------------------------------- 4. launcher
step "4/8 Menu bar launcher (Swift)"
mkdir -p "$B/swift"
for arch in arm64 x86_64; do
  xcrun swiftc -O -swift-version 5 -target "$arch-apple-macos11.0" packaging/launcher/main.swift -o "$B/swift/launcher-$arch"
done
lipo -create "$B/swift/launcher-arm64" "$B/swift/launcher-x86_64" -output "$B/swift/launcher"

# ---------------------------------------------------------------- 5. icon
step "5/8 Icon"
python3 packaging/make_icon.py "$B/AppIcon.icns"

# ---------------------------------------------------------------- 6. assemble
step "6/8 Assembling $APP_NAME.app"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources/bin"
cp "$B/swift/launcher" "$APP/Contents/MacOS/YouTubeDownloadManager"
sed "s/__VERSION__/$VERSION/g" packaging/Info.plist > "$APP/Contents/Info.plist"
cp "$B/AppIcon.icns" "$APP/Contents/Resources/AppIcon.icns"
cp packaging/native-host.sh "$APP/Contents/Resources/native-host.sh"
chmod +x "$APP/Contents/Resources/native-host.sh"
cp -R "$B/helper-dist/ytdm-helper" "$APP/Contents/Resources/helper"
cp -R web "$APP/Contents/Resources/web"
cp -R extension "$APP/Contents/Resources/extension"
cp -R "$YTDLP_DIST" "$APP/Contents/Resources/bin/yt-dlp-dist"
cp "$B/ffmpeg/ffmpeg-arm64" "$B/ffmpeg/ffmpeg-x86_64" "$APP/Contents/Resources/bin/"
find "$APP" -name .DS_Store -delete
xattr -cr "$APP"

# ---------------------------------------------------------------- 7. sign (ad hoc)
step "7/8 Signing (ad hoc; required for Apple Silicon)"
codesign --force --deep --sign - "$APP"
codesign --verify --deep --strict "$APP" && echo "signature ok"

# ---------------------------------------------------------------- 8. dmg
step "8/8 Disk image"
STAGE="$(mktemp -d)"
cp -R "$APP" "$STAGE/"
ln -s /Applications "$STAGE/Applications"
cat > "$STAGE/Read Me First.txt" <<EOF
YouTube Download Manager
========================
1. Drag "YouTube Download Manager" onto the Applications folder.
2. Open it from Applications. A download icon appears in the menu bar (top right).

If macOS says the app "cannot be opened because the developer cannot be verified":
  - Right-click (or Control-click) the app, choose Open, then click Open.
  - On macOS 15 or newer: open System Settings > Privacy & Security, scroll down,
    and click "Open Anyway" next to the app's name. You only need to do this once.

The Chrome extension is set up from the menu bar icon: "Set Up Chrome Extension...".
EOF
rm -f "$DMG"
hdiutil create -quiet -volname "$APP_NAME" -srcfolder "$STAGE" -ov -format UDZO "$DMG"
rm -rf "$STAGE"

step "Done"
du -sh "$APP" "$DMG"
echo "App: $APP"
echo "DMG: $DMG"
