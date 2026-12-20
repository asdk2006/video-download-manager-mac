# YouTube Download Manager (Mac + Chrome)

A download manager for YouTube, Facebook and many other video sites. Two parts:

- **The Mac app**: lives in your menu bar, keeps a queue and downloads with yt-dlp + ffmpeg. It has a dashboard with progress, speed, ETA, pause / resume / cancel / retry.
- **The Chrome extension**: adds a **Download** button (with a quality menu) under every YouTube video, plus a toolbar popup.

Everything runs on your Mac. The app only listens on `127.0.0.1` and only accepts requests from its own dashboard and this extension.

## Install (no Terminal needed)

1. Open **`dist/YouTube-Download-Manager.dmg`** and drag **YouTube Download Manager** onto **Applications**.
2. Open it from Applications. A download icon appears in the **menu bar** (top right) and the dashboard opens in Chrome.
3. A welcome window offers **Add Chrome Extension…** (also in the menu bar icon's menu as **Set Up Chrome Extension…**). Follow its three steps once: Developer mode → Load unpacked → choose the folder it shows you.

It works on Intel and Apple Silicon Macs running macOS 11 or newer. Nothing else needs to be installed (Python, yt-dlp and ffmpeg are inside the app).

**First time you open it on a Mac,** macOS may say it "cannot verify the developer", because the app is not notarized by Apple (that needs a paid Apple developer account). Right-click the app → **Open** → **Open**. On macOS 15 or newer: **System Settings → Privacy & Security → Open Anyway**. You only do this once. The first start also takes up to a minute while macOS scans the bundled tools once.

### The menu bar icon

| Item | What it does |
| --- | --- |
| status line | "Ready", or how many downloads are running (the count also shows next to the icon) |
| Open Dashboard | opens <http://127.0.0.1:8765> in Chrome |
| Open Downloads Folder | opens where your videos are saved |
| Set Up Chrome Extension… | copies the extension to `~/YouTube Download Manager Extension` and guides you through loading it |
| Start at Login | launch the app quietly when you log in |
| Quit | stops the app; unfinished downloads pause and can be resumed next time |

Double-clicking the app again just opens the dashboard.

**You don't need to keep the app open.** If it is closed when you click **Download** in Chrome, the extension opens it in the background and queues the video. For this to work the app must have been opened at least once from its current location (that is when it registers itself with Chrome, in `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.local.youtube_download_manager.json`). If you move the app, open it once again.

## Using it

- Open any YouTube video: a blue **Download 1080p ▾** button appears next to Like/Share. Click it to download, or click the arrow to choose a quality (up to 4K, or MP3/M4A audio).
- You can also paste a link into the dashboard.

### Other sites (Facebook and more)

The app uses yt-dlp, which understands Facebook, Vimeo, X (Twitter), Instagram, TikTok, Dailymotion, Twitch, Reddit and [well over a thousand other sites](https://github.com/yt-dlp/yt-dlp/blob/master/supportedsites.md). Three ways to use it:

1. **Floating button.** On a Facebook, Vimeo, X, Instagram, TikTok, Dailymotion or Twitch page that is a single video, a blue **Download** button appears at the bottom right.
2. **Right-click** any page, video or link and choose **Download with Download Manager**. This works on every site.
3. **Toolbar icon.** Click the extension icon on any page and press **Download this video**. Or paste a link in the dashboard.

**Whole YouTube playlist:** open the playlist page and press the **Playlist** button, or right-click a playlist link and choose **Download with Download Manager**, or use **Download whole playlist** in the extension popup, or paste the playlist link in the dashboard. A download that YouTube refuses for a moment is retried automatically.

Notes:
- **Private or friends-only videos** (common on Facebook) need your login: sign in to the site in Chrome, then turn on **Use my Chrome login** in the dashboard's Settings.
- Some sites list no resolution, so the chosen quality is only a best effort there; you get the best the site offers.
- Playlists are YouTube-only for now. A page that holds many videos downloads only the first one.
- Copy-protected (DRM) video, such as from paid streaming services, can't be downloaded.
- Links to your own computer or home network are refused.
- Videos are saved to `~/Downloads/YouTube` (change it in the dashboard's **Settings**). macOS asks once to allow access to Downloads.
- **Settings** has: simultaneous downloads, connections per download, speed limit, default quality.
- **Use my Chrome login**: turn this on for age-restricted / members-only videos, or if YouTube says "confirm you're not a bot". macOS asks once to let the app read Chrome's saved login.
- If downloads start failing, open Settings and press **Update yt-dlp**. YouTube changes often.

## Playlists

- **In the dashboard:** paste a playlist link. A list of its videos opens; untick the ones you don't want and press **Download N videos**. If the link is a video inside a playlist, you are first asked "just this video" or "choose from playlist".
- **In Chrome:** on a playlist page (`youtube.com/playlist?list=…`) a **Playlist ▾** button appears; it queues the whole playlist. On a video that belongs to a playlist, the arrow menu has **Whole playlist**.
- Each playlist is saved in its own folder, e.g. `~/Downloads/YouTube/<playlist name>/`. Private or removed videos are skipped. Up to 500 videos per playlist.
- YouTube "Mix" playlists (id starts with `RD`) never end, so they are treated as single videos.

## Where things are stored

| Path | What |
| --- | --- |
| `~/Library/Application Support/YouTube Download Manager/state.json` | your list and settings |
| `~/Library/Application Support/YouTube Download Manager/tools/` | the updatable copy of yt-dlp |
| `~/Library/Application Support/YouTube Download Manager/helper.log` | log, useful if something goes wrong |
| `~/YouTube Download Manager Extension` | the extension folder Chrome loads |

To uninstall: Quit the app, delete it from Applications, and delete the folders above (and turn off **Start at Login** first).

## Build the app yourself

```bash
./packaging/build-app.sh
```

Needs a Mac with Xcode or the Command Line Tools, and internet (it fetches PyInstaller and the Apple Silicon / Intel ffmpeg builds from PyPI). It produces `dist/YouTube Download Manager.app` and `dist/YouTube-Download-Manager.dmg`. Steps: freeze `server/server.py` with PyInstaller (universal2), compile the Swift menu bar launcher (`packaging/launcher/main.swift`) for both chips, bundle yt-dlp + ffmpeg + `web/` + `extension/`, sign ad hoc, make the DMG.

## Run from source (developers)

Double-click **`Start Download Manager.command`** or run `./start.sh`. This uses the Python in your Mac's developer tools and the tools in `bin/`; data goes to `data/`.

## Files

| Path | What |
| --- | --- |
| `server/server.py` | the helper (Python 3 standard library only) |
| `web/` | dashboard |
| `extension/` | Chrome extension (Manifest V3) |
| `packaging/` | app build: launcher source, Info.plist, icon, `build-app.sh` |
| `bin/` | yt-dlp and ffmpeg used when running from source |
| `dist/` | the built app and DMG |

## Notes

- Only download videos you have the right to save. YouTube's Terms of Service restrict downloading without permission.
- The port is `8765`. To change it, set `DLM_PORT` and edit the port in `extension/manifest.json`, `background.js` and `popup.js`.
- Optional: installing `deno` (or `node`) lets yt-dlp solve YouTube's JavaScript challenges; the app uses it automatically if found.
- The Chrome extension must still be loaded by hand (Developer mode → Load unpacked). Chrome only installs one-click extensions from the Chrome Web Store, which needs a developer account.

## Support the project

This app is free and open source. If it saves you time, you can donate **USDT** (completely optional):

- Network: **Tron (TRC-20)**
- Address: `TBwce5ecG8pop6Sjhc8CJsjKWVN7931xXB`

Send only USDT on the Tron (TRC-20) network to this address; coins sent on any other network cannot be recovered. The dashboard also has a **♥ Donate** button that shows this address with a Copy button.
