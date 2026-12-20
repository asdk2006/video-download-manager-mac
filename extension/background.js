"use strict";
// Service worker: the only part that talks to the local helper on behalf of web pages.
// (Content scripts run with youtube.com's origin, so they must go through here.)

const API = "http://127.0.0.1:8765";
const LAUNCHER = "com.local.youtube_download_manager";   // registered by the Mac app when it is opened
const NOT_SET_UP_MSG =
  "Download Manager is closed and Chrome can't open it yet. Open the YouTube Download Manager app once, then try again.";

async function call(path, body) {
  const opts = body === undefined ? {} : {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
  let res;
  try {
    res = await fetch(API + path, opts);
  } catch (_) {
    const e = new Error("Download Manager isn't running.");
    e.offline = true;
    throw e;
  }
  let data = {};
  try { data = await res.json(); } catch (_) { /* ignore */ }
  if (!res.ok) throw new Error(data.error || "Helper error (" + res.status + ")");
  return data;
}

// Open the Mac app and wait until it answers. Several clicks share one attempt.
let starting = null;
function startManager() {
  if (!starting) starting = doStart().finally(() => { starting = null; });
  return starting;
}

async function doStart() {
  try {
    await chrome.runtime.sendNativeMessage(LAUNCHER, { cmd: "start" });
  } catch (_) {
    throw new Error(NOT_SET_UP_MSG);
  }
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    await chrome.runtime.getPlatformInfo();   // an extension API call keeps this service worker awake
    try { await call("/api/ping"); return; } catch (_) { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 800));
  }
  throw new Error("Download Manager is taking too long to start. Try again in a moment.");
}

async function callStartingIfNeeded(path, body) {
  try {
    return await call(path, body);
  } catch (e) {
    if (!e.offline) throw e;
    await startManager();
    return call(path, body);
  }
}

async function updateBadge() {
  try {
    const st = await call("/api/state");
    const active = st.items.filter((i) => ["starting", "downloading", "processing"].includes(i.status)).length;
    chrome.action.setBadgeBackgroundColor({ color: "#0a84ff" });
    chrome.action.setBadgeText({ text: active ? String(active) : "" });
  } catch (_) {
    chrome.action.setBadgeText({ text: "" });
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg && msg.type === "add") {
    callStartingIfNeeded("/api/add", { url: msg.url, quality: msg.quality, title: msg.title })
      .then((r) => { sendResponse({ ok: true, result: r.result }); updateBadge(); })
      .catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;   // keep the channel open for the async reply
  }
  if (msg && msg.type === "start") {
    startManager()
      .then(() => sendResponse({ ok: true }))
      .catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  if (msg && msg.type === "donate") {
    startManager()
      .catch(() => {})                                   // still open the tab; it explains if the app is closed
      .then(() => chrome.tabs.query({ url: API + "/*" }))
      .then((tabs) => tabs.length
        ? chrome.tabs.update(tabs[0].id, { url: API + "/#donate", active: true })
        : chrome.tabs.create({ url: API + "/#donate" }))
      .then(() => sendResponse({ ok: true }));
    return true;
  }
  if (msg && msg.type === "addPlaylist") {
    callStartingIfNeeded("/api/add-playlist", { url: msg.url, quality: msg.quality })
      .then((r) => { sendResponse({ ok: true, ...r }); updateBadge(); })
      .catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  return false;
});

// ---------- right-click: "Download with Download Manager" on any page or link ----------
const MENU_ID = "ytdm-download";

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_ID,
      title: "Download with Download Manager",
      contexts: ["page", "link", "video", "frame"],
    });
  });
});

// A YouTube playlist address (not a single video, and not an endless "Mix").
function isPlaylistUrl(url) {
  try {
    const u = new URL(url);
    const list = u.searchParams.get("list") || "";
    return /(^|\.)youtube\.com$/.test(u.hostname) && u.pathname === "/playlist" && list.length >= 10 && !list.startsWith("RD");
  } catch (_) { return false; }
}

// Show the result as a small message on the page (right-clicking gives no other feedback).
function showToastInTab(tabId, text, bad) {
  if (tabId == null) return Promise.reject(new Error("no tab"));
  return chrome.scripting.executeScript({
    target: { tabId },
    args: [text, !!bad],
    func: (msg, isBad) => {
      const old = document.getElementById("ytdm-ctx-toast");
      if (old) old.remove();
      const el = document.createElement("div");
      el.id = "ytdm-ctx-toast";
      el.textContent = msg;
      el.style.cssText = "position:fixed;left:24px;bottom:24px;z-index:2147483647;max-width:420px;padding:12px 16px;" +
        "border-radius:10px;color:#fff;font:14px/1.4 -apple-system,Arial,sans-serif;box-shadow:0 8px 30px rgba(0,0,0,.4);" +
        "background:" + (isBad ? "#c62828" : "#1d1d1f");
      document.documentElement.appendChild(el);
      setTimeout(() => el.remove(), isBad ? 7000 : 3500);
    },
  });
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== MENU_ID) return;
  // A link wins over the page. (A <video> src is usually a blob: that can't be downloaded, so use the page.)
  const url = info.linkUrl || info.pageUrl || (tab && tab.url) || "";
  const tabId = tab && tab.id;
  const say = (text, bad) => showToastInTab(tabId, text, bad).catch(() => {
    chrome.action.setBadgeBackgroundColor({ color: bad ? "#c62828" : "#1fa34a" });
    chrome.action.setBadgeText({ text: bad ? "!" : "✓" });
    setTimeout(updateBadge, 4000);
  });
  try {
    const { quality } = await chrome.storage.local.get("quality");
    if (isPlaylistUrl(url)) {
      say("Reading the playlist…");
      const p = await callStartingIfNeeded("/api/add-playlist", { url, quality: quality || "1080" });
      say("Added " + p.added + " video" + (p.added === 1 ? "" : "s") + " from “" + p.name + "”");
      updateBadge();
      return;
    }
    say("Sending to Download Manager…");
    const r = await callStartingIfNeeded("/api/add", { url, quality: quality || "1080" });
    say(r.result === "added" ? "Added to Download Manager" :
        r.result === "exists" ? "You already downloaded this video." : "This video is already in your download list.");
    updateBadge();
  } catch (e) {
    say(e.message, true);
  }
});

chrome.alarms.create("badge", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === "badge") updateBadge(); });
chrome.runtime.onInstalled.addListener(updateBadge);
chrome.runtime.onStartup.addListener(updateBadge);
