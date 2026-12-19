"use strict";
// Adds a "Download" button (with a quality menu) to YouTube video and playlist pages.

(() => {
  if (window.__ytdmLoaded) return;
  window.__ytdmLoaded = true;

  const QUALITIES = [
    ["best", "Best available (up to 4K)"],
    ["1080", "1080p"],
    ["720", "720p"],
    ["480", "480p"],
    ["360", "360p"],
    ["mp3", "MP3 audio"],
    ["m4a", "M4A audio"],
  ];
  const SHORT = { best: "Best", 1080: "1080p", 720: "720p", 480: "480p", 360: "360p", mp3: "MP3", m4a: "M4A" };
  const HOST_SELECTORS = [
    "ytd-watch-metadata #actions #top-level-buttons-computed",
    "#actions #top-level-buttons-computed",
    "ytd-watch-metadata #actions-inner #menu",
    "ytd-watch-metadata #actions",
  ];
  const FLOAT_AFTER_MS = 4000;     // no row found by then -> floating button

  let quality = "1080";
  let wrap = null;
  let seen = { key: "", t: 0 };

  chrome.storage.local.get("quality", (v) => {
    if (v && v.quality && SHORT[v.quality]) { quality = v.quality; refreshLabel(); }
  });

  // ---------- what is this page? ----------
  const onYouTube = /(^|\.)youtube\.com$/.test(location.hostname);

  // Other sites: show the button only on pages that are a single video.
  function otherSiteVideoUrl() {
    const u = new URL(location.href);
    const h = u.hostname.replace(/^(www|m|mobile|web)\./, "");
    const p = u.pathname;
    let ok = false;
    if (h === "fb.watch") ok = p.length > 1;
    else if (h === "facebook.com") {
      ok = p.startsWith("/watch") ? u.searchParams.has("v")
        : /^\/(reel\/|reels\/\d|share\/[vr]\/|videos\/|video\.php|[^/]+\/videos\/)/.test(p);
    } else if (h === "vimeo.com") ok = /^\/(\d+|channels\/[^/]+\/\d+|groups\/[^/]+\/videos\/\d+)/.test(p);
    else if (h === "x.com" || h === "twitter.com") ok = /^\/[^/]+\/status\/\d+/.test(p);
    else if (h === "instagram.com") ok = /^\/(reel|reels|p|tv)\/[\w-]+/.test(p);
    else if (h === "tiktok.com") ok = /^\/@[^/]+\/video\/\d+/.test(p);
    else if (h === "dailymotion.com") ok = /^\/video\/\w+/.test(p);
    else if (h === "twitch.tv") ok = /^\/(videos\/\d+|[^/]+\/clip\/[\w-]+)/.test(p);
    return ok ? u.origin + u.pathname + u.search : null;
  }

  function videoUrl() {
    if (!onYouTube) return otherSiteVideoUrl();
    const u = new URL(location.href);
    if (u.pathname === "/watch" && /^[\w-]{11}$/.test(u.searchParams.get("v") || "")) {
      return "https://www.youtube.com/watch?v=" + u.searchParams.get("v");
    }
    const m = u.pathname.match(/^\/shorts\/([\w-]{11})/);
    return m ? "https://www.youtube.com/shorts/" + m[1] : null;
  }

  // "RD…" lists are YouTube's endless Mixes: they can't be downloaded as a whole.
  function playlistUrl() {
    if (!onYouTube) return null;
    const l = new URL(location.href).searchParams.get("list") || "";
    return /^[\w-]{10,60}$/.test(l) && !l.startsWith("RD") ? "https://www.youtube.com/playlist?list=" + l : null;
  }

  function target() {
    const v = videoUrl();
    if (v) return { kind: "video", url: v };
    const p = playlistUrl();
    if (p && location.pathname === "/playlist") return { kind: "playlist", url: p };
    return null;
  }

  function pageTitle() {
    return document.title.replace(/^\(\d+\)\s*/, "").replace(/\s*-\s*YouTube$/, "").trim();
  }

  // ---------- toast ----------
  let toastEl = null, toastTimer = null;
  function toast(msg, bad) {
    if (!toastEl) {
      toastEl = document.createElement("div");
      toastEl.id = "ytdm-toast";
      document.documentElement.appendChild(toastEl);
    }
    toastEl.textContent = msg;
    toastEl.className = bad ? "bad show" : "show";
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.className = ""; }, bad ? 7000 : 3200);
  }

  // ---------- actions ----------
  function remember(q) {
    quality = q;
    chrome.storage.local.set({ quality: q });
    refreshLabel();
    closeMenu();
  }

  function send(msg, onOk) {
    // No quick answer usually means the app was closed and is being opened right now.
    const slow = msg.type === "add" ? setTimeout(() => toast("Starting Download Manager…"), 1500) : null;
    chrome.runtime.sendMessage(msg, (res) => {
      clearTimeout(slow);
      if (chrome.runtime.lastError || !res) {
        toast("Could not reach the extension. Reload the page and try again.", true);
      } else if (!res.ok) {
        toast(res.error, true);
      } else {
        onOk(res);
      }
    });
  }

  function downloadVideo(q, url) {
    remember(q);
    // Only YouTube page titles are reliable as a placeholder; other sites get their title from the download.
    send({ type: "add", url, quality: q, title: onYouTube ? pageTitle() : "" }, (res) => {
      if (res.result === "added") toast("Added to Download Manager (" + SHORT[q] + ")");
      else if (res.result === "exists") toast("You already downloaded this video at this quality.");
      else toast("This video is already in your download list.");
    });
  }

  function downloadPlaylist(q, url) {
    remember(q);
    toast("Reading the playlist…");
    send({ type: "addPlaylist", url, quality: q }, (res) => {
      const skipped = (res.exists || 0) + (res.duplicate || 0);
      toast("Added " + res.added + " video" + (res.added === 1 ? "" : "s") + " from “" + res.name + "”" +
        (skipped ? " (" + skipped + " already there)" : ""));
    });
  }

  function download(q) {
    const t = target();
    if (!t) return;
    if (t.kind === "playlist") downloadPlaylist(q, t.url); else downloadVideo(q, t.url);
  }

  // ---------- UI ----------
  const DOWN_PATH =
    "M12 3a1 1 0 0 1 1 1v9.6l3.3-3.3a1 1 0 1 1 1.4 1.4l-5 5a1 1 0 0 1-1.4 0l-5-5a1 1 0 1 1 1.4-1.4L11 13.6V4a1 1 0 0 1 1-1zM5 19h14a1 1 0 1 1 0 2H5a1 1 0 1 1 0-2z";
  const CARET_PATH = "M7 10l5 5 5-5z";

  // YouTube enforces Trusted Types, so build everything with DOM calls (no innerHTML).
  function svgIcon(path, size) {
    const NS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", String(size));
    svg.setAttribute("height", String(size));
    svg.setAttribute("aria-hidden", "true");
    const p = document.createElementNS(NS, "path");
    p.setAttribute("fill", "currentColor");
    p.setAttribute("d", path);
    svg.appendChild(p);
    return svg;
  }

  function build() {
    const el = document.createElement("div");
    el.id = "ytdm-wrap";

    const main = document.createElement("button");
    main.type = "button";
    main.className = "ytdm-main";
    main.title = "Send to Download Manager";
    const label = document.createElement("span");
    label.className = "ytdm-label";
    label.textContent = "Download";
    main.append(svgIcon(DOWN_PATH, 20), label);
    main.addEventListener("click", (e) => { e.stopPropagation(); download(quality); });

    const caret = document.createElement("button");
    caret.type = "button";
    caret.className = "ytdm-caret";
    caret.title = "Choose quality";
    caret.setAttribute("aria-label", "Choose quality");
    caret.appendChild(svgIcon(CARET_PATH, 16));
    caret.addEventListener("click", (e) => { e.stopPropagation(); toggleMenu(); });

    el.append(main, caret);
    return el;
  }

  function refreshLabel() {
    const l = wrap && wrap.querySelector(".ytdm-label");
    if (!l) return;
    const t = target();
    l.textContent = (t && t.kind === "playlist" ? "Playlist " : "Download ") + SHORT[quality];
  }

  let menuEl = null;
  function closeMenu() { if (menuEl) { menuEl.remove(); menuEl = null; } }
  function toggleMenu() {
    if (menuEl) return closeMenu();
    const t = target();
    if (!t) return;
    menuEl = document.createElement("div");
    menuEl.id = "ytdm-menu";
    const head = (text) => {
      const h = document.createElement("div");
      h.className = "ytdm-head";
      h.textContent = text;
      menuEl.appendChild(h);
    };
    if (t.kind === "playlist") head("Download the whole playlist as:");
    QUALITIES.forEach(([key, label]) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = (key === quality ? "✓ " : "") + label;
      if (key === quality) b.className = "sel";
      b.addEventListener("click", (e) => { e.stopPropagation(); download(key); });
      menuEl.appendChild(b);
    });
    const pl = t.kind === "video" ? playlistUrl() : null;
    if (pl) {                                     // video that belongs to a playlist
      const hr = document.createElement("div");
      hr.className = "ytdm-sep";
      menuEl.appendChild(hr);
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = "Whole playlist (" + SHORT[quality] + ")";
      b.addEventListener("click", (e) => { e.stopPropagation(); downloadPlaylist(quality, pl); });
      menuEl.appendChild(b);
    }
    const hr2 = document.createElement("div");
    hr2.className = "ytdm-sep";
    menuEl.appendChild(hr2);
    const don = document.createElement("button");
    don.type = "button";
    don.className = "ytdm-donate";
    don.textContent = "♥ Support this project";
    don.addEventListener("click", (e) => {
      e.stopPropagation();
      closeMenu();
      chrome.runtime.sendMessage({ type: "donate" });
    });
    menuEl.appendChild(don);
    document.documentElement.appendChild(menuEl);
    const r = wrap.getBoundingClientRect();           // fixed position: never clipped by YouTube's row
    const mh = menuEl.offsetHeight;
    const below = r.bottom + 6 + mh < window.innerHeight;
    menuEl.style.top = (below ? r.bottom + 6 : Math.max(8, r.top - 6 - mh)) + "px";
    menuEl.style.left = Math.max(8, Math.min(r.left, window.innerWidth - menuEl.offsetWidth - 8)) + "px";
  }
  document.addEventListener("click", closeMenu, true);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeMenu(); });
  window.addEventListener("scroll", closeMenu, { passive: true });

  // ---------- keep the button mounted (YouTube is a single-page app that re-renders a lot) ----------
  function ensure() {
    const t = target();
    if (!t) {
      if (wrap) { wrap.remove(); wrap = null; closeMenu(); }
      seen = { key: "", t: 0 };
      return;
    }
    const key = t.kind + ":" + t.url;
    if (seen.key !== key) { seen = { key, t: Date.now() }; closeMenu(); }
    if (!wrap) wrap = build();
    refreshLabel();

    let host = null;
    if (t.kind === "video" && onYouTube) {
      for (const sel of HOST_SELECTORS) {
        const c = document.querySelector(sel);
        if (c && c.offsetParent !== null) { host = c; break; }
      }
    }
    if (host) {
      if (wrap.parentElement !== host) {
        wrap.className = "inline";
        host.appendChild(wrap);
      }
    } else if (t.kind === "playlist" || !onYouTube || location.pathname.startsWith("/shorts/") || Date.now() - seen.t > FLOAT_AFTER_MS) {
      if (wrap.parentElement !== document.documentElement) {
        wrap.className = "floating";
        document.documentElement.appendChild(wrap);
      }
    }
  }

  // ---------- videos inside a feed (Facebook home, Instagram, X …): a Download button on hover ----------
  let feedBtn = null, feedVideo = null, feedRaf = 0, feedHideT = 0;

  function postLinkFor(video) {
    const here = otherSiteVideoUrl();
    if (here) return here;                                   // already on the video's own page
    let box = video.closest('[role="article"], article');
    if (!box) { box = video; for (let i = 0; i < 12 && box.parentElement; i++) box = box.parentElement; }
    const strong = /\/(reel|reels|videos|watch|share\/[vr]|status|video|tv)(\/|$)|\/video\.php/;
    const weak = /\/(posts|permalink\.php|p)(\/|$)|\/permalink\.php/;
    let best = null, weakBest = null;
    for (const a of box.querySelectorAll("a[href]")) {
      let u;
      try { u = new URL(a.href, location.href); } catch (e) { continue; }
      if (!/^https?:$/.test(u.protocol)) continue;
      const h = u.hostname.replace(/^(www|m|mobile|web)\./, "");
      const here = location.hostname.replace(/^(www|m|mobile|web)\./, "");
      if (h !== here && h !== "fb.watch") continue;
      if (h === "fb.watch" || strong.test(u.pathname)) { best = best || u; }
      else if (weak.test(u.pathname)) { weakBest = weakBest || u; }
      if (best) break;
    }
    const u = best || weakBest;
    if (!u) return null;
    const keep = /\/(watch|video\.php|permalink\.php)/.test(u.pathname) ? ["v", "story_fbid", "id"] : [];
    const q = new URLSearchParams();
    for (const k of keep) if (u.searchParams.has(k)) q.set(k, u.searchParams.get(k));
    return u.origin + u.pathname + (q.toString() ? "?" + q : "");
  }

  function ensureFeedBtn() {
    if (feedBtn) return feedBtn;
    const b = document.createElement("button");
    b.type = "button";
    b.id = "ytdm-feed-btn";
    b.title = "Send this video to Download Manager";
    b.style.cssText = "position:fixed;z-index:2147483647;display:none;align-items:center;gap:6px;height:34px;padding:0 12px;" +
      "border:0;border-radius:17px;background:#1a73e8;color:#fff;font:600 13px -apple-system,Arial,sans-serif;cursor:pointer;" +
      "box-shadow:0 2px 10px rgba(0,0,0,.45)";
    b.appendChild(svgIcon(DOWN_PATH, 16));
    b.appendChild(document.createTextNode("Download"));
    b.addEventListener("mouseenter", () => clearTimeout(feedHideT));
    b.addEventListener("mouseleave", () => { feedHideT = setTimeout(hideFeedBtn, 400); });
    b.addEventListener("click", (e) => {
      e.preventDefault(); e.stopPropagation();
      const v = feedVideo;
      const url = v && postLinkFor(v);
      if (!url) {
        toast("Could not find this video's link. Right-click the post's time or date and choose “Download with Download Manager”.", true);
        return;
      }
      downloadVideo(quality, url);
    }, true);
    document.documentElement.appendChild(b);
    feedBtn = b;
    return b;
  }

  function hideFeedBtn() { if (feedBtn) feedBtn.style.display = "none"; feedVideo = null; }

  function onFeedMove(e) {
    if (feedRaf || onYouTube || !alive()) return;
    const x = e.clientX, y = e.clientY;
    feedRaf = requestAnimationFrame(() => {
      feedRaf = 0;
      if (feedBtn && feedBtn.matches(":hover")) return;
      let found = null;
      for (const v of document.querySelectorAll("video")) {
        const r = v.getBoundingClientRect();
        if (r.width < 160 || r.height < 90) continue;
        if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) { found = { v, r }; break; }
      }
      if (!found) { clearTimeout(feedHideT); feedHideT = setTimeout(hideFeedBtn, 600); return; }
      if (otherSiteVideoUrl() && wrap) { hideFeedBtn(); return; }   // the page already has the main button
      clearTimeout(feedHideT);
      const b = ensureFeedBtn();
      feedVideo = found.v;
      b.style.left = Math.max(8, Math.min(found.r.left + 10, innerWidth - 130)) + "px";
      b.style.top = Math.max(8, found.r.top + 10) + "px";
      b.style.display = "inline-flex";
    });
  }
  document.addEventListener("mousemove", onFeedMove, { passive: true });
  window.addEventListener("scroll", () => { if (feedBtn && feedBtn.style.display !== "none") hideFeedBtn(); }, { passive: true });

  // After the extension is reloaded or updated, this old copy of the script is cut off from it.
  // Stop quietly (and remove the dead button) instead of throwing "Extension context invalidated".
  function alive() {
    try { return !!(chrome.runtime && chrome.runtime.id); } catch (e) { return false; }
  }
  function onNavigate() { if (alive()) ensure(); else shutdown(); }
  function shutdown() {
    clearInterval(timer);
    window.removeEventListener("yt-navigate-finish", onNavigate);
    if (wrap) { wrap.remove(); wrap = null; }
    if (feedBtn) { feedBtn.remove(); feedBtn = null; }
    document.removeEventListener("mousemove", onFeedMove);
  }
  window.addEventListener("yt-navigate-finish", onNavigate);
  const timer = setInterval(onNavigate, 1200);
  ensure();
})();
