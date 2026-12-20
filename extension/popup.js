"use strict";

const API = "http://127.0.0.1:8765";
const $ = (id) => document.getElementById(id);
const ACTIVE = ["starting", "downloading", "processing"];
const LABEL = {
  queued: "Waiting", starting: "Starting…", downloading: "Downloading", processing: "Processing",
  paused: "Paused", completed: "Done", error: "Failed", cancelled: "Cancelled",
};

async function api(path, body) {
  const opts = body === undefined ? {} : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  };
  const res = await fetch(API + path, opts);
  let data = {};
  try { data = await res.json(); } catch (_) { /* ignore */ }
  if (!res.ok) throw new Error(data.error || "Helper error (" + res.status + ")");
  return data;
}

function fmtBytes(n) {
  const u = ["B", "KB", "MB", "GB"]; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return (i < 2 ? n.toFixed(0) : n.toFixed(1)) + " " + u[i];
}

let currentUrl = null;
let rendered = "";

function setStatus(cls, text) {
  $("status").className = cls;
  $("status").querySelector("span").textContent = text;
}

function render(st) {
  setStatus("ok", "Running");
  $("offline").hidden = true;
  $("current").hidden = !currentUrl;

  const key = JSON.stringify(st.items.slice(0, 8).map((i) => [i.id, i.status, i.percent, i.speed, i.title]));
  if (key === rendered) return;
  rendered = key;

  const list = $("list");
  list.textContent = "";
  st.items.slice(0, 8).forEach((it) => {
    const li = document.createElement("li");
    li.className = it.status;
    const t = document.createElement("div"); t.className = "t"; t.textContent = it.title; t.title = it.title;
    const m = document.createElement("div"); m.className = "m";
    const info = document.createElement("span");
    let txt = LABEL[it.status] || it.status;
    if (it.status === "downloading") txt += " · " + Math.round(it.percent) + "%" + (it.speed ? " · " + fmtBytes(it.speed) + "/s" : "");
    if (it.status === "completed" && it.filesize) txt += " · " + fmtBytes(it.filesize);
    if (it.status === "error") txt += (it.error ? " · " + it.error.slice(0, 60) : "");
    info.textContent = txt;
    m.appendChild(info);
    const act = rowAction(it);
    if (act) m.appendChild(act);
    const bar = document.createElement("div"); bar.className = "bar";
    const fill = document.createElement("div"); fill.style.width = (it.status === "completed" ? 100 : it.percent || 0) + "%";
    bar.appendChild(fill);
    li.append(t, m, bar);
    list.appendChild(li);
  });
  $("empty").hidden = st.items.length > 0;
  const active = st.items.filter((i) => ACTIVE.includes(i.status)).length;
  $("summary").textContent = active ? active + " downloading" : "";
}

function rowAction(it) {
  const mk = (label, path) => {
    const b = document.createElement("button");
    b.textContent = label;
    b.addEventListener("click", async () => {
      try { await api("/api/downloads/" + it.id + "/" + path, {}); } catch (_) { /* shown on next poll */ }
      rendered = ""; poll();
    });
    return b;
  };
  if (ACTIVE.includes(it.status)) return mk("Pause", "pause");
  if (it.status === "paused") return mk("Resume", "resume");
  if (it.status === "error" || it.status === "cancelled") return mk("Retry", "retry");
  if (it.status === "completed") return mk("Show", "reveal");
  return null;
}

async function poll() {
  try {
    const st = await api("/api/state");
    if (!$("quality").options.length) {
      st.qualities.forEach((q) => {
        const o = document.createElement("option"); o.value = q.key; o.textContent = q.label; $("quality").appendChild(o);
      });
      const saved = await chrome.storage.local.get("quality");
      $("quality").value = saved.quality || st.settings.default_quality;
    }
    render(st);
  } catch (_) {
    setStatus("bad", "Closed");
    $("offline").hidden = false;
    $("current").hidden = true;
    $("list").textContent = "";
    $("empty").hidden = true;
    rendered = "";
  }
}

let listUrl = "";

async function detectCurrentVideo() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.url) return;
  let u;
  try { u = new URL(tab.url); } catch (_) { return; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return;          // chrome://, file:// …
  if (u.origin === API) return;                                           // the dashboard itself
  if (u.hostname === "www.youtube.com") {
    const m = u.pathname.match(/^\/shorts\/([\w-]{11})/);
    const v = u.pathname === "/watch" ? u.searchParams.get("v") : null;
    if (v && /^[\w-]{11}$/.test(v)) currentUrl = "https://www.youtube.com/watch?v=" + v;
    else if (m) currentUrl = "https://www.youtube.com/shorts/" + m[1];
    const list = u.searchParams.get("list") || "";
    if (/^[\w-]{10,60}$/.test(list) && !list.startsWith("RD") && (u.pathname === "/playlist" || currentUrl)) {
      listUrl = "https://www.youtube.com/playlist?list=" + list;
      $("dl-list").hidden = false;
    }
    if (!currentUrl) {                                                    // no single video on this page
      if (!listUrl) return;
      $("dl").hidden = true;                                              // a playlist page: only the playlist button
    }
  } else {
    u.hash = "";
    currentUrl = u.toString();                                            // any other site: let yt-dlp decide
  }
  const title = (tab.title || "").replace(/^\(\d+\)\s*/, "").replace(/\s*-\s*YouTube$/, "");
  $("cur-title").textContent = title || u.hostname;
  $("cur-site").textContent = u.hostname.replace(/^www\./, "");
  $("current").hidden = false;
}

$("dl").addEventListener("click", async () => {
  const msg = $("cur-msg");
  msg.hidden = true; msg.className = "msg";
  try {
    await chrome.storage.local.set({ quality: $("quality").value });
    // through the background worker, so a closed Download Manager is started automatically
    const res = await chrome.runtime.sendMessage({ type: "add", url: currentUrl, quality: $("quality").value, title: "" });
    if (!res || !res.ok) throw new Error((res && res.error) || "Could not add the video.");
    const r = res;
    msg.textContent = r.result === "added" ? "Added to the queue." : r.result === "exists" ? "Already downloaded." : "Already in your list.";
    msg.hidden = false;
    rendered = ""; poll();
  } catch (e) {
    msg.textContent = e.message; msg.className = "msg bad"; msg.hidden = false;
  }
});

$("dl-list").addEventListener("click", async () => {
  const msg = $("cur-msg"), b = $("dl-list");
  msg.className = "msg"; msg.textContent = "Reading the playlist…"; msg.hidden = false;
  b.disabled = true;
  try {
    await chrome.storage.local.set({ quality: $("quality").value });
    const r = await chrome.runtime.sendMessage({ type: "addPlaylist", url: listUrl, quality: $("quality").value });
    if (!r || !r.ok) throw new Error((r && r.error) || "Could not add the playlist.");
    const skipped = (r.exists || 0) + (r.duplicate || 0);
    msg.textContent = "Added " + r.added + " video" + (r.added === 1 ? "" : "s") + (skipped ? " (" + skipped + " already there)" : "") + ".";
    rendered = ""; poll();
  } catch (e) {
    msg.textContent = e.message; msg.className = "msg bad";
  }
  b.disabled = false;
});

$("start").addEventListener("click", async () => {
  const b = $("start"), msg = $("start-msg");
  b.disabled = true; b.textContent = "Starting…"; msg.hidden = true;
  let res;
  try { res = await chrome.runtime.sendMessage({ type: "start" }); }
  catch (e) { res = { ok: false, error: e.message }; }
  b.disabled = false; b.textContent = "Start Download Manager";
  if (res && res.ok) { rendered = ""; poll(); }
  else { msg.textContent = (res && res.error) || "Could not start."; msg.hidden = false; }
});

$("open").addEventListener("click", async () => {
  const tabs = await chrome.tabs.query({ url: API + "/*" });
  if (tabs.length) {
    await chrome.tabs.update(tabs[0].id, { active: true });
    await chrome.windows.update(tabs[0].windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url: API + "/" });
  }
  window.close();
});

$("donate").addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "donate" });
  window.close();
});

detectCurrentVideo().then(poll);
setInterval(poll, 1000);
