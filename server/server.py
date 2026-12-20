#!/usr/bin/env python3
"""YouTube Download Manager - local helper.

A small HTTP server that listens on 127.0.0.1 only. It keeps a download queue,
runs yt-dlp for each download, and exposes a JSON API used by the dashboard
(web/) and by the Chrome extension (extension/).

Standard library only, so it runs on the Python 3 that ships with macOS (3.9+).
"""
from __future__ import annotations

import ipaddress
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
import uuid
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

APP_VERSION = "0.3.1"

ROOT = Path(__file__).resolve().parent.parent


def _env_path(name, default):
    v = os.environ.get(name)
    return Path(v) if v else default


# Running from the project folder these point inside it. The Mac app (see packaging/) sets
# them so that data and the updatable yt-dlp live in ~/Library/Application Support.
WEB_DIR = _env_path("DLM_WEB_DIR", ROOT / "web")
DATA_DIR = _env_path("DLM_DATA_DIR", ROOT / "data")
BIN_DIR = _env_path("DLM_BIN_DIR", ROOT / "bin")                 # writable tools (yt-dlp is updated here)
BUNDLED_BIN = _env_path("DLM_BUNDLED_BIN", None)                 # read-only tools shipped inside the app
STATE_FILE = DATA_DIR / "state.json"

PORT = int(os.environ.get("DLM_PORT", "8765"))
# Chrome extension id. It is fixed by the "key" field in extension/manifest.json,
# so only *our* extension (plus our own dashboard) may talk to this server.
EXTENSION_ID = os.environ.get("DLM_EXTENSION_ID", "gecdpmffccfllohdalakhfnfjdaokljf")

YT_HOSTS = ("youtube.com", "youtu.be", "youtube-nocookie.com")
VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")

ACTIVE = ("starting", "downloading", "processing")
IN_FLIGHT = ACTIVE + ("queued", "paused")

# key -> (label, yt-dlp format selector, kind)
QUALITIES = {
    "best": ("Best available (up to 4K)", "bv*+ba/b", "video"),
    "1080": ("1080p", "bv*[height<=1080]+ba/b[height<=1080]/bv*+ba/b", "video"),
    "720": ("720p", "bv*[height<=720]+ba/b[height<=720]/bv*+ba/b", "video"),
    "480": ("480p", "bv*[height<=480]+ba/b[height<=480]/bv*+ba/b", "video"),
    "360": ("360p", "bv*[height<=360]+ba/b[height<=360]/bv*+ba/b", "video"),
    "mp3": ("MP3 audio", "ba/b", "mp3"),
    "m4a": ("M4A audio", "ba[ext=m4a]/ba/b", "m4a"),
}

DEFAULT_SETTINGS = {
    "download_dir": str(Path.home() / "Downloads" / "YouTube"),
    "max_concurrent": 2,
    "connections": 4,
    "speed_limit": "",
    "use_chrome_cookies": False,
    "cookies_browser": "chrome",
    "default_quality": "1080",
}
COOKIE_BROWSERS = ("chrome", "brave", "edge", "firefox", "safari", "chromium")


# --------------------------------------------------------------------------
# helpers
# --------------------------------------------------------------------------
def extended_path() -> str:
    extra = ["/opt/homebrew/bin", "/usr/local/bin", str(Path.home() / ".deno" / "bin")]
    return os.pathsep.join([os.environ.get("PATH", "")] + extra)


def ensure_user_ytdlp():
    """In the Mac app, yt-dlp ships read-only inside the app. Copy it somewhere writable once,
    so the 'Update yt-dlp' button can replace it without touching the signed app."""
    if not BUNDLED_BIN or (BIN_DIR / "yt-dlp-dist").exists():
        return
    src = BUNDLED_BIN / "yt-dlp-dist"
    if not src.is_dir():
        return
    BIN_DIR.mkdir(parents=True, exist_ok=True)
    tmp = BIN_DIR / "yt-dlp-dist.tmp"
    shutil.rmtree(tmp, ignore_errors=True)
    shutil.copytree(src, tmp, symlinks=True)
    wrapper = BIN_DIR / "yt-dlp"
    wrapper.write_text('#!/bin/sh\nexec "$(dirname "$0")/yt-dlp-dist/yt-dlp_macos" "$@"\n')
    os.chmod(wrapper, 0o755)
    os.rename(tmp, BIN_DIR / "yt-dlp-dist")


def find_tool(name: str):
    if name == "ffmpeg" and BUNDLED_BIN:                 # pick the build that matches this Mac's chip
        import platform
        arch = "arm64" if platform.machine() == "arm64" else "x86_64"
        p = BUNDLED_BIN / ("ffmpeg-" + arch)
        if p.exists() and os.access(p, os.X_OK):
            return str(p)
    for base in (BIN_DIR, BUNDLED_BIN):
        if base is None:
            continue
        local = base / name
        if local.exists() and os.access(local, os.X_OK):
            return str(local)
    found = shutil.which(name, path=extended_path())
    if found:
        return found
    if name == "yt-dlp":
        venv = ROOT / ".venv" / "bin" / "yt-dlp"
        if venv.exists():
            return str(venv)
    return None


def parse_youtube(url: str):
    """Return the 11-char video id of a single-video YouTube URL, else None."""
    try:
        u = urlparse((url or "").strip())
    except ValueError:
        return None
    if u.scheme not in ("http", "https"):
        return None
    host = (u.hostname or "").lower()
    if not any(host == h or host.endswith("." + h) for h in YT_HOSTS):
        return None
    vid = None
    if host == "youtu.be" or host.endswith(".youtu.be"):
        vid = u.path.strip("/").split("/")[0]
    else:
        q = parse_qs(u.query)
        if u.path == "/watch" and q.get("v"):
            vid = q["v"][0]
        else:
            m = re.match(r"^/(shorts|embed|live|v)/([^/?#]+)", u.path)
            if m:
                vid = m.group(2)
    if vid and VIDEO_ID_RE.match(vid):
        return vid
    return None


BAD_LINK = "That doesn't look like a link to a video page. Copy the address from the browser's address bar."


def _is_local_host(host: str) -> bool:
    """Block addresses on this computer / home network, so a link can't point yt-dlp at them."""
    if host == "localhost" or host.endswith((".localhost", ".local", ".internal", ".lan", ".home.arpa")):
        return True
    try:
        ip = ipaddress.ip_address(host.strip("[]"))
    except ValueError:
        return "." not in host          # single-word names like "router" are local
    return ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_unspecified


def check_video_url(url: str):
    """Validate a link the user wants to download. Returns (clean_url, youtube_video_id_or_None)."""
    url = (url or "").strip()
    if not url or len(url) > 2000:
        raise ValueError(BAD_LINK)
    try:
        u = urlparse(url)
        host = (u.hostname or "").lower()
    except ValueError:
        raise ValueError(BAD_LINK)
    if u.scheme not in ("http", "https") or not host or u.username or u.password:
        raise ValueError(BAD_LINK)
    if _is_local_host(host):
        raise ValueError("That address is on your own computer or network, not a video site.")
    if any(host == h or host.endswith("." + h) for h in YT_HOSTS):
        vid = parse_youtube(url)
        if not vid:
            raise ValueError("That YouTube link isn't a single video. Open the video and copy its address, or paste a playlist link.")
        return "https://www.youtube.com/watch?v=" + vid, vid
    return u._replace(fragment="").geturl(), None


def parse_playlist(url: str):
    """Return the playlist id (the `list=` parameter) of a YouTube URL, else None."""
    try:
        u = urlparse((url or "").strip())
    except ValueError:
        return None
    host = (u.hostname or "").lower()
    if u.scheme not in ("http", "https") or not any(host == h or host.endswith("." + h) for h in YT_HOSTS):
        return None
    pid = (parse_qs(u.query).get("list") or [None])[0]
    if pid and re.match(r"^[A-Za-z0-9_-]{10,60}$", pid):
        return pid
    return None


def safe_dirname(name: str) -> str:
    """Turn a playlist title into a safe single folder name."""
    s = re.sub(r"[\x00-\x1f/\\:*?\"<>|]", "_", name or "").strip().lstrip(".").strip()
    return s[:80] or "Playlist"


MAX_PLAYLIST = 500


def num(text):
    try:
        v = float(text)
        return v
    except (TypeError, ValueError):
        return None


def json_list(text):
    try:
        v = json.loads(text)
        return v if isinstance(v, list) else []
    except (TypeError, ValueError):
        return []


def pretty_site(key: str) -> str:
    """yt-dlp extractor name -> something readable, e.g. 'FacebookReel' -> 'Facebook'."""
    for prefix, name in (("Youtube", "YouTube"), ("Facebook", "Facebook"), ("Twitter", "X (Twitter)"),
                         ("Instagram", "Instagram"), ("TikTok", "TikTok"), ("Vimeo", "Vimeo"),
                         ("Dailymotion", "Dailymotion"), ("Twitch", "Twitch"), ("Reddit", "Reddit")):
        if key.startswith(prefix):
            return name
    if key == "Generic":
        return ""
    return re.sub(r"(?<=[a-z0-9])(?=[A-Z])", " ", key)


# failures that usually go away if the download is simply started again
TEMPORARY_ERRORS = re.compile(r"HTTP Error (403|429|500|502|503)|timed out|Connection reset|Remote end closed|"
                              r"Temporary failure|IncompleteRead", re.I)


def friendly_error(raw: str):
    low = raw.lower()
    if "unsupported url" in low:
        return "No video found at that link. Open the page where the video plays and copy that address."
    if "drm" in low and ("protected" in low or "encrypted" in low):
        return "This video is copy-protected (DRM) and can't be downloaded."
    if any(s in low for s in ("login required", "log in", "logged in", "logged-in", "registered users",
                              "cannot parse data", "sign in to view", "requires authentication")):
        return ("This video may need a login (private, friends-only, or the site wants an account). "
                "Sign in to the site in Chrome, turn on 'Use my Chrome login' in Settings, then retry.")
    if "not a bot" in low or "sign in to confirm" in low:
        return "YouTube wants a signed-in browser. Turn on 'Use my Chrome login' in Settings, then retry."
    if "private video" in low or "members-only" in low or "members only" in low:
        return "This video needs your account. Turn on 'Use my Chrome login' in Settings (you must be signed in to YouTube in Chrome)."
    if "confirm your age" in low or "age-restricted" in low or "inappropriate for some users" in low:
        return "Age-restricted video. Turn on 'Use my Chrome login' in Settings (you must be signed in to YouTube in Chrome)."
    if "video unavailable" in low or "has been removed" in low or "no longer available" in low:
        return "This video is unavailable."
    if "requested format is not available" in low or "http error 403" in low or "unable to extract" in low:
        return "The site changed something, or this link isn't supported. Click 'Update yt-dlp' in Settings and retry."
    if "ffmpeg" in low and ("not found" in low or "not installed" in low):
        return "ffmpeg is missing (needed to merge video and audio). See README."
    if "no space left" in low:
        return "The disk is full."
    return None


# --------------------------------------------------------------------------
# download manager
# --------------------------------------------------------------------------
class Manager:
    def __init__(self):
        self.lock = threading.RLock()
        self.items = {}      # id -> dict
        self.procs = {}      # id -> Popen
        self.intent = {}     # id -> "pause" | "cancel"
        self.settings = dict(DEFAULT_SETTINGS)
        try:
            ensure_user_ytdlp()
        except Exception as e:
            print("could not prepare yt-dlp:", e, file=sys.stderr)
        self.ytdlp = find_tool("yt-dlp")
        self.ffmpeg = find_tool("ffmpeg")
        self.js_runtime = self._find_js_runtime()
        self.ytdlp_version = None   # filled in by _warm(); the first run can take ~20s on macOS
        self.updating = False
        self.update_log = ""
        self._load()
        self.stopping = False
        threading.Thread(target=self._warm, daemon=True).start()
        threading.Thread(target=self._scheduler, daemon=True).start()

    def _warm(self):
        """Run the tools once so macOS finishes its first-launch security scan."""
        self.ytdlp_version = self._ytdlp_version()
        if self.ffmpeg:
            try:
                subprocess.run([self.ffmpeg, "-version"], capture_output=True, timeout=120)
            except Exception:
                pass

    # ---- tools ----
    def _find_js_runtime(self):
        for name in ("deno", "node"):
            p = find_tool(name)
            if p:
                return (name, p)
        return None

    def _ytdlp_version(self):
        if not self.ytdlp:
            return None
        try:
            out = subprocess.run([self.ytdlp, "--version"], capture_output=True, text=True, timeout=180)
            return out.stdout.strip() or None
        except Exception:
            return None

    # ---- persistence ----
    def _load(self):
        try:
            data = json.loads(STATE_FILE.read_text())
        except Exception:
            return
        self.settings.update({k: v for k, v in data.get("settings", {}).items() if k in DEFAULT_SETTINGS})
        for it in data.get("items", []):
            if not isinstance(it, dict) or "id" not in it:
                continue
            if it.get("status") in ACTIVE:
                it["status"] = "paused"   # interrupted by a restart; user can resume
                it["speed"] = 0
            self.items[it["id"]] = it

    def _save(self):
        with self.lock:
            payload = {
                "settings": self.settings,
                "items": [self._public(i) for i in self.items.values()],
            }
        try:
            DATA_DIR.mkdir(parents=True, exist_ok=True)
            tmp = STATE_FILE.with_suffix(".tmp")
            tmp.write_text(json.dumps(payload, indent=1))
            os.replace(tmp, STATE_FILE)
        except Exception as e:  # never crash on a failed save
            print("could not save state:", e, file=sys.stderr)

    @staticmethod
    def _public(item):
        return {k: v for k, v in item.items() if not k.startswith("_")}

    # ---- public state ----
    def state(self):
        with self.lock:
            items = sorted(self.items.values(), key=lambda i: i["added"], reverse=True)
            return {
                "items": [self._public(i) for i in items],
                "settings": dict(self.settings),
                "qualities": [{"key": k, "label": v[0], "kind": v[2]} for k, v in QUALITIES.items()],
                "info": {
                    "app_version": APP_VERSION,
                    "ytdlp": self.ytdlp_version,
                    "ytdlp_found": bool(self.ytdlp),
                    "ffmpeg": bool(self.ffmpeg),
                    "js_runtime": self.js_runtime[0] if self.js_runtime else None,
                    "updating": self.updating,
                    "update_log": self.update_log,
                },
            }

    # ---- actions ----
    def add(self, url, quality, title_hint="", force=False, playlist="", save=True):
        clean_url, vid = check_video_url(url)
        if quality not in QUALITIES:
            quality = self.settings.get("default_quality", "1080")
            if quality not in QUALITIES:
                quality = "1080"
        if not self.ytdlp:
            raise ValueError("yt-dlp was not found. See README for how to install it.")
        with self.lock:
            for it in self.items.values():
                if it.get("url") == clean_url and it["quality"] == quality:
                    if it["status"] in IN_FLIGHT:
                        return it["id"], "duplicate"
                    if it["status"] == "completed" and not force and it.get("filepath") and os.path.exists(it["filepath"]):
                        return it["id"], "exists"
            item = {
                "id": uuid.uuid4().hex[:10],
                "url": clean_url,
                "video_id": vid,                       # YouTube only (gives an instant thumbnail)
                "file_tag": vid or "",                 # the id yt-dlp puts in the file name
                "site": "YouTube" if vid else (urlparse(clean_url).hostname or "").lower().replace("www.", ""),
                "thumbnail": "",
                "title": (title_hint or "").strip()[:200] or "Fetching title...",
                "channel": "",
                "duration": None,
                "quality": quality,
                "playlist": (playlist or "")[:200],
                "status": "queued",
                "stage": "",
                "percent": 0.0,
                "downloaded": 0,
                "total": 0,
                "speed": 0,
                "eta": None,
                "filepath": "",
                "filesize": 0,
                "error": "",
                "hint": "",
                "added": time.time(),
                "finished": None,
            }
            self.items[item["id"]] = item
        if save:
            self._save()
        return item["id"], "added"

    # ---- playlists ----
    def _dir_of(self, it):
        base = self.settings["download_dir"]
        return os.path.join(base, safe_dirname(it["playlist"])) if it.get("playlist") else base

    def _auth_args(self):
        s = self.settings
        args = []
        if s["use_chrome_cookies"]:
            args += ["--cookies-from-browser", s["cookies_browser"]]
        if self.js_runtime and (self.ytdlp_version or "") >= "2025.11":
            args += ["--js-runtimes", "%s:%s" % self.js_runtime]
        return args

    def playlist_info(self, url):
        """List the videos of a playlist without downloading anything."""
        pid = parse_playlist(url)
        if not pid:
            raise ValueError("That link has no playlist in it.")
        if pid.startswith("RD"):
            raise ValueError("YouTube 'Mix' playlists never end, so they can't be downloaded as a whole. Open a normal playlist, or download single videos.")
        if not self.ytdlp:
            raise ValueError("yt-dlp was not found. See README.")
        cmd = [self.ytdlp, "--ignore-config", "--flat-playlist", "--dump-single-json", "--no-warnings",
               "--playlist-end", str(MAX_PLAYLIST)] + self._auth_args() + \
              ["--", "https://www.youtube.com/playlist?list=" + pid]
        try:
            out = subprocess.run(cmd, capture_output=True, text=True, timeout=180,
                                 env=dict(os.environ, PATH=extended_path()))
        except subprocess.TimeoutExpired:
            raise ValueError("YouTube took too long to answer. Try again.")
        if out.returncode != 0:
            err = [l for l in out.stderr.splitlines() if "ERROR" in l]
            msg = re.sub(r"^ERROR:\s*(\[[^\]]+\]\s*)?", "", err[-1] if err else "could not read the playlist").strip()
            raise ValueError(friendly_error(msg) or "Could not read the playlist: " + msg[:200])
        data = json.loads(out.stdout)
        raw = data.get("entries") or []
        entries = []
        for e in raw:
            vid = (e or {}).get("id") or ""
            title = (e.get("title") or "") if e else ""
            # flat entries without a title are private / removed videos: nothing to download
            if not VIDEO_ID_RE.match(vid) or not title or title in ("[Private video]", "[Deleted video]"):
                continue
            dur = e.get("duration")
            entries.append({"id": vid, "title": title, "duration": int(dur) if dur else None})
        return {
            "id": pid,
            "title": data.get("title") or "Playlist",
            "channel": data.get("channel") or data.get("uploader") or "",
            "entries": entries,
            "skipped": len(raw) - len(entries),
            "truncated": len(raw) >= MAX_PLAYLIST,
        }

    def add_playlist(self, items, quality, name):
        counts = {"added": 0, "exists": 0, "duplicate": 0}
        for e in items[:MAX_PLAYLIST]:
            vid = str((e or {}).get("id", ""))
            if not VIDEO_ID_RE.match(vid):
                continue
            _, result = self.add("https://www.youtube.com/watch?v=" + vid, quality,
                                 str(e.get("title", "")), playlist=name, save=False)
            counts[result] += 1
        self._save()
        return counts

    def pause(self, id):
        with self.lock:
            it = self.items.get(id)
            if not it:
                raise KeyError(id)
            if it["status"] == "queued":
                it["status"] = "paused"
            elif it["status"] in ACTIVE and id in self.procs:
                self.intent[id] = "pause"
                self._stop_proc(self.procs[id])
        self._save()

    def resume(self, id):
        with self.lock:
            it = self.items.get(id)
            if not it:
                raise KeyError(id)
            if it["status"] in ("paused", "error", "cancelled"):
                it.update(status="queued", error="", hint="", speed=0, eta=None, auto_retries=0, not_before=0)
        self._save()

    def cancel(self, id):
        with self.lock:
            it = self.items.get(id)
            if not it:
                raise KeyError(id)
            if it["status"] in ACTIVE and id in self.procs:
                self.intent[id] = "cancel"
                self._stop_proc(self.procs[id])
            elif it["status"] in ("queued", "paused"):
                it.update(status="cancelled", speed=0, eta=None)
                self._cleanup_partials(it)
        self._save()

    def remove(self, id, trash_file=False):
        with self.lock:
            it = self.items.get(id)
            if not it:
                raise KeyError(id)
            if it["status"] in ACTIVE and id in self.procs:
                self.intent[id] = "cancel"
                self._stop_proc(self.procs[id])
            path = it.get("filepath")
            if it["status"] != "completed":
                self._cleanup_partials(it)
            self.items.pop(id, None)
        if trash_file and path and os.path.exists(path):
            self._trash(path)
        self._save()

    def clear_finished(self):
        with self.lock:
            for id in [i for i, it in self.items.items() if it["status"] in ("completed", "cancelled", "error")]:
                self.items.pop(id, None)
        self._save()

    def reveal(self, id):
        path = self._file_of(id)
        subprocess.Popen(["open", "-R", path])

    def open_file(self, id):
        path = self._file_of(id)
        subprocess.Popen(["open", path])

    def _file_of(self, id):
        with self.lock:
            it = self.items.get(id)
            if not it:
                raise KeyError(id)
            path = it.get("filepath")
        if not path or not os.path.exists(path):
            raise ValueError("The file is not there (moved or deleted).")
        return path

    @staticmethod
    def _trash(path):
        script = 'on run argv\n tell application "Finder" to delete (POSIX file (item 1 of argv) as alias)\nend run'
        subprocess.run(["osascript", "-e", script, path], capture_output=True, timeout=30)

    def set_settings(self, patch):
        clean = {}
        if "download_dir" in patch:
            d = os.path.expanduser(str(patch["download_dir"]).strip())
            if not os.path.isabs(d):
                raise ValueError("Download folder must be a full path.")
            os.makedirs(d, exist_ok=True)
            clean["download_dir"] = d
        if "max_concurrent" in patch:
            clean["max_concurrent"] = max(1, min(6, int(patch["max_concurrent"])))
        if "connections" in patch:
            clean["connections"] = max(1, min(16, int(patch["connections"])))
        if "speed_limit" in patch:
            s = str(patch["speed_limit"]).strip()
            if s and not re.match(r"^\d+(\.\d+)?[KkMm]?$", s):
                raise ValueError("Speed limit looks like 500K or 2M (or empty for no limit).")
            clean["speed_limit"] = s
        if "use_chrome_cookies" in patch:
            clean["use_chrome_cookies"] = bool(patch["use_chrome_cookies"])
        if "cookies_browser" in patch:
            if patch["cookies_browser"] not in COOKIE_BROWSERS:
                raise ValueError("Unknown browser.")
            clean["cookies_browser"] = patch["cookies_browser"]
        if "default_quality" in patch:
            if patch["default_quality"] not in QUALITIES:
                raise ValueError("Unknown quality.")
            clean["default_quality"] = patch["default_quality"]
        with self.lock:
            self.settings.update(clean)
        self._save()

    def update_ytdlp(self):
        with self.lock:
            if self.updating:
                return
            self.updating = True
            self.update_log = "Updating..."
        threading.Thread(target=self._do_update, daemon=True).start()

    def _do_update(self):
        try:
            log = self._update_bundled_ytdlp()
        except Exception as e:
            log = "Update failed: %s" % e
        with self.lock:
            self.updating = False
            self.update_log = log

    def _update_bundled_ytdlp(self):
        """Replace bin/yt-dlp-dist with the newest official release (official GitHub release only)."""
        dist = BIN_DIR / "yt-dlp-dist"
        if not dist.is_dir() or self.ytdlp != str(BIN_DIR / "yt-dlp"):
            return "This yt-dlp was installed another way. Update it with the tool you used (for example: brew upgrade yt-dlp)."
        api = "https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest"
        req = urllib.request.Request(api, headers={"User-Agent": "ytdm-helper"})
        latest = json.loads(urllib.request.urlopen(req, timeout=30).read())["tag_name"]
        if latest == self.ytdlp_version:
            return "Already up to date (%s)." % latest
        url = "https://github.com/yt-dlp/yt-dlp/releases/download/%s/yt-dlp_macos.zip" % latest
        tmp = Path(tempfile.mkdtemp(prefix="ytdm-update-"))
        try:
            zpath = tmp / "yt-dlp_macos.zip"
            req = urllib.request.Request(url, headers={"User-Agent": "ytdm-helper"})
            with urllib.request.urlopen(req, timeout=60) as r, open(zpath, "wb") as f:
                shutil.copyfileobj(r, f)
            out = tmp / "out"
            subprocess.run(["unzip", "-q", str(zpath), "-d", str(out)], check=True, timeout=120)
            exe = out / "yt-dlp_macos"
            if not exe.exists():
                return "Update failed: unexpected download contents."
            os.chmod(exe, 0o755)
            old = BIN_DIR / "yt-dlp-dist.old"
            shutil.rmtree(old, ignore_errors=True)
            os.rename(dist, old)
            shutil.move(str(out), str(dist))
            shutil.rmtree(old, ignore_errors=True)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
        self.ytdlp_version = None
        self.ytdlp_version = self._ytdlp_version()   # also lets macOS scan the new build once
        return "Updated to %s." % (self.ytdlp_version or latest)

    # ---- process control ----
    @staticmethod
    def _stop_proc(proc):
        """Ask yt-dlp (and its ffmpeg children) to stop; escalate if it ignores us."""
        def killer():
            for sig, wait in ((signal.SIGINT, 3), (signal.SIGTERM, 3), (signal.SIGKILL, 0)):
                try:
                    os.killpg(proc.pid, sig)
                except (ProcessLookupError, PermissionError):
                    return
                end = time.time() + wait
                while time.time() < end:
                    if proc.poll() is not None:
                        return
                    time.sleep(0.1)
        threading.Thread(target=killer, daemon=True).start()

    def _cleanup_partials(self, it):
        vid = it.get("file_tag") or it.get("video_id")
        d = self._dir_of(it)
        if not vid or len(vid) < 3 or not os.path.isdir(d):
            return
        tag = "[%s]" % vid
        for fn in os.listdir(d):
            if tag in fn and re.search(r"\.(part|ytdl|temp)\b|\.f\d+\.", fn):
                try:
                    os.remove(os.path.join(d, fn))
                except OSError:
                    pass

    # ---- scheduler ----
    def _scheduler(self):
        while not self.stopping:
            try:
                with self.lock:
                    active = sum(1 for i in self.items.values() if i["status"] in ACTIVE)
                    now = time.time()
                    queued = sorted((i for i in self.items.values()
                                     if i["status"] == "queued" and i.get("not_before", 0) <= now),
                                    key=lambda i: i["added"])
                    for it in queued:
                        if active >= self.settings["max_concurrent"]:
                            break
                        self._start(it)
                        active += 1
            except Exception as e:
                print("scheduler error:", e, file=sys.stderr)
            time.sleep(0.5)

    def _build_cmd(self, it):
        s = self.settings
        label, fmt, kind = QUALITIES[it["quality"]]
        out_dir = self._dir_of(it)
        os.makedirs(out_dir, exist_ok=True)
        cmd = [
            self.ytdlp, "--ignore-config", "--no-playlist", "--playlist-items", "1", "--newline", "--progress", "--no-colors",
            "--no-mtime", "--continue", "--retries", "10", "--fragment-retries", "10",
            "--socket-timeout", "30", "-N", str(s["connections"]),
            "-P", out_dir, "-o", "%(title).150B [%(id)s].%(ext)s",
            "-f", fmt,
            "--progress-template",
            "download:DLMP|%(progress.status)s|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|"
            "%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s|%(info.format_id)s",
            "--progress-template", "postprocess:DLMQ|%(progress.status)s|%(progress.postprocessor)s",
            "--print",
            "before_dl:DLMI|%(id)s|%(duration)s|%(requested_formats.:.filesize)j|"
            "%(requested_formats.:.filesize_approx)j|%(.{title,channel,uploader,thumbnail,extractor_key})j",
            "--print", "after_move:DLMF|%(filepath)s",
        ]
        if kind == "video":
            cmd += ["-S", "res,vcodec:h264,acodec:aac", "--merge-output-format", "mp4"]
        elif kind == "mp3":
            cmd += ["-x", "--audio-format", "mp3", "--audio-quality", "0"]
        elif kind == "m4a":
            cmd += ["-x", "--audio-format", "m4a"]
        if self.ffmpeg:
            cmd += ["--ffmpeg-location", self.ffmpeg]
        if s["speed_limit"]:
            cmd += ["--limit-rate", s["speed_limit"]]
        cmd += self._auth_args()
        cmd += ["--", it["url"]]
        return cmd

    def _start(self, it):
        """Called with self.lock held."""
        try:
            cmd = self._build_cmd(it)
            proc = subprocess.Popen(
                cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                bufsize=1, start_new_session=True,
                env=dict(os.environ, PATH=extended_path(), PYTHONUNBUFFERED="1"),
            )
        except Exception as e:
            it.update(status="error", error="Could not start yt-dlp: %s" % e)
            return
        it.update(status="starting", stage="Connecting", error="", hint="", speed=0, eta=None)
        self.procs[it["id"]] = proc
        threading.Thread(target=self._reader, args=(it["id"], proc), daemon=True).start()

    def _reader(self, id, proc):
        st = {"last_fmt": None, "idx": 0, "done": 0.0, "cur_total": 0.0, "expected": 0.0, "n": 1}
        tail = deque(maxlen=40)
        filepath = ""
        for raw in proc.stdout:
            line = raw.rstrip("\n")
            try:
                if line.startswith("DLMP|"):
                    self._on_progress(id, line.split("|"), st)
                elif line.startswith("DLMQ|"):
                    self._on_post(id, line.split("|"))
                elif line.startswith("DLMI|"):
                    self._on_info(id, line.split("|", 5), st)
                elif line.startswith("DLMF|"):
                    filepath = line[5:].strip()
                else:
                    tail.append(line)
            except Exception as e:  # a bad line must never kill the reader
                tail.append("parse error: %s" % e)
        rc = proc.wait()
        self._finish(id, rc, filepath, list(tail))

    def _on_info(self, id, p, st):
        # DLMI|id|duration|filesize list|filesize_approx list|{"title":..,"channel":..}
        if len(p) < 6:
            return
        sizes = json_list(p[3])
        approx = json_list(p[4])
        total = 0.0
        for i in range(max(len(sizes), len(approx))):
            a = sizes[i] if i < len(sizes) else None
            b = approx[i] if i < len(approx) else None
            total += float(a or b or 0)
        st["expected"] = total
        st["n"] = max(len(sizes), len(approx), 1)
        try:
            meta = json.loads(p[5])
        except ValueError:
            meta = {}
        with self.lock:
            it = self.items.get(id)
            if not it:
                return
            if meta.get("title"):
                it["title"] = meta["title"]
            who = meta.get("channel") or meta.get("uploader")
            if who:
                it["channel"] = str(who)
            thumb = meta.get("thumbnail")
            if isinstance(thumb, str) and thumb.startswith(("http://", "https://")):
                it["thumbnail"] = thumb
            if meta.get("extractor_key"):
                it["site"] = pretty_site(str(meta["extractor_key"]))
            media_id = p[1].strip()
            if media_id and media_id != "NA":
                it["file_tag"] = media_id
            d = num(p[2])
            if d:
                it["duration"] = int(d)
            if total:
                it["total"] = int(total)

    def _on_progress(self, id, p, st):
        # DLMP|status|downloaded|total|estimate|speed|eta|format_id
        if len(p) < 8:
            return
        downloaded = num(p[2]) or 0.0
        total = num(p[3]) or num(p[4]) or 0.0
        speed = num(p[5]) or 0.0
        fmt = p[7]
        if st["last_fmt"] is not None and fmt != st["last_fmt"]:
            st["done"] += st["cur_total"]
            st["idx"] += 1
        st["last_fmt"] = fmt
        st["cur_total"] = total or downloaded
        done = st["done"] + downloaded
        if st["expected"] > 0:
            overall_total = max(st["expected"], done)
            pct = done / overall_total * 100
        else:
            overall_total = st["done"] + (total or downloaded)
            frac = (downloaded / total) if total else 0
            pct = (st["idx"] + frac) / max(st["n"], 1) * 100
        eta = None
        if speed > 0 and st["expected"] > 0:
            eta = max(0, int((st["expected"] - done) / speed))
        elif num(p[6]) is not None:
            eta = int(num(p[6]))
        with self.lock:
            it = self.items.get(id)
            if not it or it["status"] not in ACTIVE:
                return
            it.update(
                status="downloading", stage="Downloading",
                percent=round(min(pct, 99.9), 1), downloaded=int(done),
                total=int(st["expected"] or overall_total), speed=int(speed), eta=eta,
            )

    def _on_post(self, id, p):
        # DLMQ|status|postprocessor
        if len(p) < 3 or p[1] != "started":
            return
        names = {
            "Merger": "Merging video and audio",
            "ExtractAudio": "Converting audio",
            "MoveFiles": "Finishing",
            "FFmpegMetadata": "Finishing",
        }
        with self.lock:
            it = self.items.get(id)
            if not it or it["status"] not in ACTIVE:
                return
            it.update(status="processing", stage=names.get(p[2], "Processing"), speed=0, eta=None, percent=99.9)

    def _finish(self, id, rc, filepath, tail):
        with self.lock:
            self.procs.pop(id, None)
            intent = self.intent.pop(id, None)
            it = self.items.get(id)
            if not it:
                return
            it.update(speed=0, eta=None, stage="")
            if intent == "pause":
                it["status"] = "paused"
            elif intent == "cancel":
                it["status"] = "cancelled"
                self._cleanup_partials(it)
            elif rc == 0:
                it.update(status="completed", percent=100.0, finished=time.time())
                if filepath and os.path.exists(filepath):
                    it["filepath"] = filepath
                    it["filesize"] = os.path.getsize(filepath)
                    it["total"] = it["filesize"]
                    it["downloaded"] = it["filesize"]
            else:
                errs = [l for l in tail if "ERROR" in l]
                msg = (errs[-1] if errs else (tail[-1] if tail else "yt-dlp failed (code %s)" % rc))
                msg = re.sub(r"^ERROR:\s*(\[[^\]]+\]\s*)?([A-Za-z0-9_-]{11}:\s*)?", "", msg).strip()
                tries = it.get("auto_retries", 0)
                if tries < 2 and TEMPORARY_ERRORS.search(msg):
                    # sites (YouTube especially, on long playlists) refuse a request now and then
                    it.update(status="queued", stage="Retrying", auto_retries=tries + 1, not_before=time.time() + 5)
                else:
                    it.update(status="error", error=msg[:400], hint=friendly_error(msg) or "")
        self._save()

    def shutdown(self):
        """Stop children politely so their .part files can be resumed later."""
        self.stopping = True
        with self.lock:
            procs = list(self.procs.items())
            for id, _ in procs:
                self.intent[id] = "pause"
        for _, proc in procs:
            try:
                os.killpg(proc.pid, signal.SIGINT)
            except (ProcessLookupError, PermissionError):
                pass
        end = time.time() + 5
        while time.time() < end and any(p.poll() is None for _, p in procs):
            time.sleep(0.1)
        for _, proc in procs:
            if proc.poll() is None:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except (ProcessLookupError, PermissionError):
                    pass
        with self.lock:
            for it in self.items.values():
                if it["status"] in ACTIVE:
                    it["status"] = "paused"
        self._save()


MANAGER = None  # set in main()

# --------------------------------------------------------------------------
# HTTP layer
# --------------------------------------------------------------------------
STATIC = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
    "/favicon.svg": ("favicon.svg", "image/svg+xml"),
}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "YTDM/" + APP_VERSION

    def log_message(self, fmt, *args):
        pass

    # -- security: only our own pages and our own extension may talk to us --
    def _allowed_origins(self):
        return {
            "http://127.0.0.1:%d" % PORT,
            "http://localhost:%d" % PORT,
            "chrome-extension://%s" % EXTENSION_ID,
        }

    def _guard(self):
        host = (self.headers.get("Host") or "").lower()
        if host not in ("127.0.0.1:%d" % PORT, "localhost:%d" % PORT):
            self._send(403, {"error": "bad host"})
            return False
        origin = self.headers.get("Origin")
        if origin is not None and origin not in self._allowed_origins():
            self._send(403, {"error": "origin not allowed"})
            return False
        return True

    def _cors(self):
        origin = self.headers.get("Origin")
        if origin and origin in self._allowed_origins():
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")

    def _send(self, code, obj=None, raw=None, ctype="application/json"):
        body = raw if raw is not None else json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self._cors()
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        if not self._guard():
            return
        self.send_response(204)
        self.send_header("Content-Length", "0")
        self._cors()
        self.end_headers()

    def do_GET(self):
        if not self._guard():
            return
        path = urlparse(self.path).path
        if path in STATIC:
            name, ctype = STATIC[path]
            f = WEB_DIR / name
            if f.exists():
                return self._send(200, raw=f.read_bytes(), ctype=ctype)
            return self._send(404, {"error": "not found"})
        if path == "/api/ping":
            return self._send(200, {"ok": True, "app": "ytdm", "version": APP_VERSION})
        if path == "/api/state":
            return self._send(200, MANAGER.state())
        self._send(404, {"error": "not found"})

    def do_POST(self):
        if not self._guard():
            return
        path = urlparse(self.path).path
        try:
            length = int(self.headers.get("Content-Length") or 0)
            if length > 65536:
                return self._send(413, {"error": "too large"})
            body = json.loads(self.rfile.read(length) or b"{}") if length else {}
            if not isinstance(body, dict):
                raise ValueError("bad request")
            self._route(path, body)
        except KeyError:
            self._send(404, {"error": "No such download."})
        except (ValueError, TypeError) as e:
            self._send(400, {"error": str(e)})
        except Exception as e:
            print("request error:", repr(e), file=sys.stderr)
            self._send(500, {"error": "internal error"})

    def _route(self, path, body):
        m = MANAGER
        if path == "/api/add":
            id, result = m.add(body.get("url", ""), body.get("quality", ""), body.get("title", ""), bool(body.get("force")))
            return self._send(200, {"ok": True, "id": id, "result": result})
        if path == "/api/playlist":
            return self._send(200, {"ok": True, "playlist": m.playlist_info(body.get("url", ""))})
        if path == "/api/add-playlist":
            items, name = body.get("items"), str(body.get("name") or "")
            if not isinstance(items, list):          # one-click mode: resolve everything here
                info = m.playlist_info(body.get("url", ""))
                items, name = info["entries"], info["title"]
            if not items:
                raise ValueError("That playlist has no videos to download.")
            counts = m.add_playlist(items, body.get("quality", ""), name or "Playlist")
            return self._send(200, {"ok": True, "name": name, **counts})
        if path == "/api/settings":
            m.set_settings(body)
            return self._send(200, {"ok": True})
        if path == "/api/update-ytdlp":
            m.update_ytdlp()
            return self._send(200, {"ok": True})
        if path == "/api/clear-finished":
            m.clear_finished()
            return self._send(200, {"ok": True})
        if path == "/api/pick-folder":
            out = subprocess.run(
                ["osascript", "-e", 'POSIX path of (choose folder with prompt "Choose the download folder")'],
                capture_output=True, text=True, timeout=300,
            )
            if out.returncode != 0:
                return self._send(200, {"ok": True, "cancelled": True})
            return self._send(200, {"ok": True, "path": out.stdout.strip().rstrip("/") or "/"})
        mt = re.match(r"^/api/downloads/([0-9a-f]{10})/(\w+)$", path)
        if mt:
            id, action = mt.groups()
            if action == "pause":
                m.pause(id)
            elif action == "resume" or action == "retry":
                m.resume(id)
            elif action == "cancel":
                m.cancel(id)
            elif action == "remove":
                m.remove(id, trash_file=bool(body.get("trash_file")))
            elif action == "reveal":
                m.reveal(id)
            elif action == "open":
                m.open_file(id)
            else:
                return self._send(404, {"error": "unknown action"})
            return self._send(200, {"ok": True})
        self._send(404, {"error": "not found"})


def main():
    global MANAGER
    for stream in (sys.stdout, sys.stderr):      # make log lines show up immediately (also in the frozen app)
        try:
            stream.reconfigure(line_buffering=True)
        except Exception:
            pass
    MANAGER = Manager()
    try:
        httpd = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    except OSError as e:
        print("Cannot listen on 127.0.0.1:%d (%s). Is the helper already running?" % (PORT, e))
        sys.exit(1)
    httpd.daemon_threads = True

    def stop(*_):
        print("\nStopping... (unfinished downloads can be resumed next time)")
        MANAGER.shutdown()
        threading.Thread(target=httpd.shutdown, daemon=True).start()

    signal.signal(signal.SIGINT, stop)
    signal.signal(signal.SIGTERM, stop)

    print("YouTube Download Manager helper %s" % APP_VERSION)
    print("  dashboard : http://127.0.0.1:%d" % PORT)
    print("  yt-dlp    : %s" % (MANAGER.ytdlp or "NOT FOUND"))
    print("  ffmpeg    : %s" % (MANAGER.ffmpeg or "NOT FOUND (HD merging will fail)"))
    print("  js runtime: %s" % (MANAGER.js_runtime[1] if MANAGER.js_runtime else "none (ok for most videos)"))
    print("  saving to : %s" % MANAGER.settings["download_dir"])
    print("Leave this window open while downloading. Press Ctrl+C to stop.")
    httpd.serve_forever()


if __name__ == "__main__":
    main()
