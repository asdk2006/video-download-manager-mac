"use strict";

const $ = (id) => document.getElementById(id);
const listEl = $("list");
const rows = new Map();          // download id -> { el, refs }
let lastState = null;
let connected = false;
let qualitiesFilled = false;

// ---------- helpers ----------
async function api(path, body) {
  const opts = body === undefined ? {} : {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
  const res = await fetch(path, opts);
  let data = {};
  try { data = await res.json(); } catch (_) { /* ignore */ }
  if (!res.ok) throw new Error(data.error || ("Request failed (" + res.status + ")"));
  return data;
}

function fmtBytes(n) {
  if (!n) return "0 MB";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return (n >= 100 || i === 0 ? n.toFixed(0) : n.toFixed(1)) + " " + u[i];
}
function fmtSpeed(n) { return n ? fmtBytes(n) + "/s" : ""; }
function fmtTime(s) {
  if (s == null) return "";
  s = Math.round(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  if (h) return h + ":" + String(m).padStart(2, "0") + ":" + String(sec).padStart(2, "0");
  return m + ":" + String(sec).padStart(2, "0");
}
function fmtEta(s) {
  if (s == null) return "";
  if (s < 60) return s + "s left";
  if (s < 3600) return Math.round(s / 60) + " min left";
  return (s / 3600).toFixed(1) + " h left";
}

let toastTimer = null;
function toast(msg, bad) {
  const t = $("toast");
  t.textContent = msg;
  t.className = "toast" + (bad ? " bad" : "");
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, bad ? 6000 : 3000);
}

const STATUS_LABEL = {
  queued: "Waiting", starting: "Starting…", downloading: "Downloading", processing: "Processing",
  paused: "Paused", completed: "Done", error: "Failed", cancelled: "Cancelled",
};

// ---------- list rendering ----------
function buttonsFor(it) {
  const b = (act, label, cls) => `<button class="small ${cls || ""}" data-act="${act}">${label}</button>`;
  switch (it.status) {
    case "queued": return b("cancel", "Cancel");
    case "starting":
    case "downloading":
    case "processing": return b("pause", "Pause") + b("cancel", "Cancel");
    case "paused": return b("resume", "Resume") + b("cancel", "Cancel");
    case "completed":
      return b("reveal", "Show in Finder") + b("open", "Open") + b("remove", "Remove from list") + b("trash", "Move file to Trash", "danger");
    case "error":
    case "cancelled": return b("retry", "Retry") + b("remove", "Remove");
    default: return "";
  }
}

function makeRow(it) {
  const el = document.createElement("li");
  el.className = "item";
  el.dataset.id = it.id;
  el.innerHTML = `
    <div class="thumb"><span class="dur" hidden></span></div>
    <div class="body">
      <div class="title"></div>
      <div class="meta"></div>
      <div class="bar"><div></div></div>
      <div class="errtext" hidden></div>
      <div class="errtext hint" hidden></div>
      <div class="btns"></div>
    </div>`;
  const refs = {
    thumb: el.querySelector(".thumb"),
    dur: el.querySelector(".dur"),
    title: el.querySelector(".title"),
    meta: el.querySelector(".meta"),
    fill: el.querySelector(".bar > div"),
    err: el.querySelectorAll(".errtext")[0],
    hint: el.querySelectorAll(".errtext")[1],
    btns: el.querySelector(".btns"),
    btnKey: "",
  };
  refs.thumbSet = "";
  return { el, refs };
}

function updateRow(row, it, qualityLabels) {
  const r = row.refs;
  row.el.className = "item " + it.status;
  r.title.textContent = it.title;
  r.title.title = it.title;
  // YouTube thumbnails are known instantly; other sites report theirs once the download starts
  const thumb = it.video_id ? `https://i.ytimg.com/vi/${it.video_id}/mqdefault.jpg` : (it.thumbnail || "");
  if (thumb && r.thumbSet !== thumb) {
    r.thumb.style.backgroundImage = `url("${thumb.replace(/"/g, "%22")}")`;
    r.thumbSet = thumb;
  }
  if (it.duration) { r.dur.textContent = fmtTime(it.duration); r.dur.hidden = false; }

  const parts = [];
  const label = it.status === "processing" && it.stage ? it.stage : STATUS_LABEL[it.status] || it.status;
  if (it.status === "downloading") {
    parts.push(Math.round(it.percent) + "%");
    if (it.total) parts.push(fmtBytes(it.downloaded) + " of " + fmtBytes(it.total));
    if (it.speed) parts.push(fmtSpeed(it.speed));
    if (it.eta != null) parts.push(fmtEta(it.eta));
  } else if (it.status === "completed") {
    if (it.filesize) parts.push(fmtBytes(it.filesize));
  } else if (it.status === "paused" && it.percent) {
    parts.push(Math.round(it.percent) + "%");
  }
  if (it.site && it.site !== "YouTube") parts.push(it.site);
  if (it.channel) parts.push(it.channel);
  parts.push(qualityLabels[it.quality] || it.quality);
  if (it.playlist) parts.push("📁 " + it.playlist);
  // everything is set with textContent, so titles/channels can never inject HTML
  r.meta.textContent = "";
  const badge = document.createElement("span");
  badge.className = "badge " + it.status;
  badge.textContent = label;
  r.meta.appendChild(badge);
  parts.forEach((p) => {
    const s = document.createElement("span");
    s.textContent = p;
    r.meta.appendChild(s);
  });

  r.fill.style.width = (it.status === "completed" ? 100 : it.percent || 0) + "%";

  r.err.hidden = !(it.status === "error" && it.error);
  r.err.textContent = it.error || "";
  r.hint.hidden = !(it.status === "error" && it.hint);
  r.hint.textContent = it.hint || "";

  const key = it.status;
  if (r.btnKey !== key) { r.btns.innerHTML = buttonsFor(it); r.btnKey = key; }
}

function renderList(state) {
  const labels = {};
  state.qualities.forEach((q) => { labels[q.key] = q.label; });
  const ids = state.items.map((i) => i.id);

  for (const [id, row] of rows) {
    if (!ids.includes(id)) { row.el.remove(); rows.delete(id); }
  }
  state.items.forEach((it, idx) => {
    let row = rows.get(it.id);
    if (!row) { row = makeRow(it); rows.set(it.id, row); }
    updateRow(row, it, labels);
    const at = listEl.children[idx];
    if (at !== row.el) listEl.insertBefore(row.el, at || null);
  });

  $("empty").hidden = state.items.length > 0;
  const active = state.items.filter((i) => ["starting", "downloading", "processing"].includes(i.status));
  const waiting = state.items.filter((i) => i.status === "queued").length;
  const speed = active.reduce((a, i) => a + (i.speed || 0), 0);
  let text = state.items.length ? state.items.length + " in list" : "No downloads yet";
  if (active.length) text = active.length + " downloading" + (speed ? " · " + fmtSpeed(speed) : "") + (waiting ? " · " + waiting + " waiting" : "");
  $("summary-text").textContent = text;
  document.title = active.length ? "↓ " + active.length + " · Download Manager" : "YouTube Download Manager";
}

function renderBanner(state) {
  const b = $("banner");
  const i = state.info;
  const msgs = [];
  let bad = false;
  if (!i.ytdlp_found) { msgs.push("yt-dlp was not found, so nothing can be downloaded. See the README."); bad = true; }
  if (i.ytdlp_found && !i.ytdlp) msgs.push("Getting ready for the first time… this can take up to a minute. Downloads you add now will start automatically.");
  if (!i.ffmpeg) msgs.push("ffmpeg was not found. Videos above 360p need it to merge video and audio. See the README.");
  b.hidden = msgs.length === 0;
  b.className = "banner" + (bad ? " bad" : "");
  b.textContent = msgs.join(" ");
}

function fillQualities(state) {
  if (qualitiesFilled) return;
  for (const sel of [$("quality"), $("s-quality")]) {
    sel.innerHTML = "";
    state.qualities.forEach((q) => {
      const o = document.createElement("option");
      o.value = q.key; o.textContent = q.label; sel.appendChild(o);
    });
  }
  const saved = localStorage.getItem("ytdm.quality");
  $("quality").value = saved && state.qualities.some((q) => q.key === saved) ? saved : state.settings.default_quality;
  qualitiesFilled = true;
}

function setConn(ok, text) {
  connected = ok;
  const c = $("conn");
  c.className = "conn " + (ok ? "ok" : "bad");
  c.querySelector("span").textContent = text;
}

// ---------- polling ----------
async function poll() {
  try {
    const st = await api("/api/state");
    lastState = st;
    fillQualities(st);
    renderList(st);
    renderBanner(st);
    setConn(true, "Helper running" + (st.info.ytdlp ? " · yt-dlp " + st.info.ytdlp : ""));
    if ($("settings").open) refreshAbout(st);
  } catch (e) {
    setConn(false, "Helper not reachable");
  }
  setTimeout(poll, connected ? 1000 : 2500);
}

// ---------- actions ----------
// ---------- playlists ----------
function playlistId(url) {
  try {
    const u = new URL(url);
    if (!/(^|\.)(youtube\.com|youtu\.be)$/.test(u.hostname)) return null;
    const l = u.searchParams.get("list");
    return l && /^[\w-]{10,60}$/.test(l) && !l.startsWith("RD") ? l : null;   // "RD…" mixes never end
  } catch (_) { return null; }
}
function hasVideo(url) {
  try {
    const u = new URL(url);
    return !!u.searchParams.get("v") || u.hostname === "youtu.be" || u.pathname.startsWith("/shorts/");
  } catch (_) { return false; }
}

let plData = null;
function fmtDur(s) { return s ? fmtTime(s) : ""; }

function updatePlCount() {
  const boxes = [...$("pl-list").querySelectorAll("input[type=checkbox]")];
  const n = boxes.filter((b) => b.checked).length;
  $("pl-count").textContent = n + " of " + boxes.length + " selected";
  $("pl-all").checked = n === boxes.length;
  $("pl-add").disabled = n === 0;
  $("pl-add").textContent = n ? "Download " + n + " video" + (n === 1 ? "" : "s") : "Download";
}

async function openPlaylist(url) {
  plData = null;
  $("pl-title").textContent = "Playlist";
  $("pl-loading").hidden = false;
  $("pl-error").hidden = true;
  $("pl-body").hidden = true;
  $("pl-add").disabled = true;
  $("playlist").showModal();
  try {
    const r = await api("/api/playlist", { url });
    plData = r.playlist;
    $("pl-title").textContent = plData.title;
    const list = $("pl-list");
    list.textContent = "";
    plData.entries.forEach((en) => {
      const li = document.createElement("li");
      const label = document.createElement("label");
      const cb = document.createElement("input");
      cb.type = "checkbox"; cb.checked = true; cb.dataset.id = en.id;
      cb.addEventListener("change", updatePlCount);
      const t = document.createElement("span"); t.className = "pt"; t.textContent = en.title; t.title = en.title;
      const d = document.createElement("span"); d.className = "pd"; d.textContent = fmtDur(en.duration);
      label.append(cb, t, d);
      li.appendChild(label);
      list.appendChild(li);
    });
    const notes = ["Saved in a folder named “" + plData.title + "” · quality: " + $("quality").selectedOptions[0].textContent];
    if (plData.skipped) notes.push(plData.skipped + " private or removed video(s) left out.");
    if (plData.truncated) notes.push("Only the first 500 videos are listed.");
    $("pl-note").textContent = notes.join(" ");
    $("pl-loading").hidden = true;
    $("pl-body").hidden = false;
    updatePlCount();
  } catch (err) {
    $("pl-loading").hidden = true;
    $("pl-error").textContent = err.message;
    $("pl-error").hidden = false;
  }
}

$("pl-all").addEventListener("change", () => {
  const on = $("pl-all").checked;
  $("pl-list").querySelectorAll("input[type=checkbox]").forEach((b) => { b.checked = on; });
  updatePlCount();
});
$("pl-cancel").addEventListener("click", () => $("playlist").close());
$("pl-add").addEventListener("click", async () => {
  if (!plData) return;
  const ids = new Set([...$("pl-list").querySelectorAll("input:checked")].map((b) => b.dataset.id));
  const items = plData.entries.filter((en) => ids.has(en.id));
  $("pl-add").disabled = true;
  try {
    const r = await api("/api/add-playlist", { items, name: plData.title, quality: $("quality").value });
    $("playlist").close();
    $("url").value = "";
    const skipped = r.exists + r.duplicate;
    toast("Added " + r.added + " video" + (r.added === 1 ? "" : "s") + (skipped ? " (" + skipped + " already there)" : ""));
    poll_now();
  } catch (err) {
    toast(err.message, true);
    $("pl-add").disabled = false;
  }
});

async function addSingle(url) {
  localStorage.setItem("ytdm.quality", $("quality").value);
  try {
    const r = await api("/api/add", { url, quality: $("quality").value });
    $("url").value = "";
    toast(r.result === "added" ? "Added to the queue" : r.result === "exists" ? "You already downloaded this one" : "Already in the list");
    poll_now();
  } catch (err) {
    toast(err.message, true);
  }
}

let choiceUrl = "";
$("choice-cancel").addEventListener("click", () => $("choice").close());
$("choice-one").addEventListener("click", () => { $("choice").close(); addSingle(choiceUrl); });
$("choice-list").addEventListener("click", () => { $("choice").close(); openPlaylist(choiceUrl); });

$("add-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const url = $("url").value.trim();
  if (!url) return;
  localStorage.setItem("ytdm.quality", $("quality").value);
  if (playlistId(url)) {
    if (hasVideo(url)) { choiceUrl = url; $("choice").showModal(); } else { openPlaylist(url); }
    return;
  }
  addSingle(url);
});

let pollNowPending = false;
function poll_now() {
  if (pollNowPending) return;
  pollNowPending = true;
  setTimeout(async () => {
    pollNowPending = false;
    try { const st = await api("/api/state"); lastState = st; renderList(st); } catch (_) { /* ignore */ }
  }, 250);
}

listEl.addEventListener("click", async (e) => {
  const btn = e.target.closest("button[data-act]");
  if (!btn) return;
  const id = btn.closest(".item").dataset.id;
  const act = btn.dataset.act;
  try {
    if (act === "trash") {
      if (!confirm("Move this video file to the Trash?")) return;
      await api("/api/downloads/" + id + "/remove", { trash_file: true });
    } else {
      await api("/api/downloads/" + id + "/" + act, {});
    }
    poll_now();
  } catch (err) {
    toast(err.message, true);
  }
});

$("btn-clear").addEventListener("click", async () => {
  try { await api("/api/clear-finished", {}); poll_now(); } catch (err) { toast(err.message, true); }
});

// ---------- settings ----------
function refreshAbout(st) {
  const i = st.info;
  $("about-text").textContent =
    "yt-dlp " + (i.ytdlp || "…") + " · ffmpeg " + (i.ffmpeg ? "ok" : "missing") +
    " · JS runtime " + (i.js_runtime || "none") + " · helper " + i.app_version;
  $("s-update").disabled = i.updating;
  $("update-log").textContent = i.update_log || "";
}

$("btn-settings").addEventListener("click", () => {
  if (!lastState) return;
  const s = lastState.settings;
  $("s-dir").value = s.download_dir;
  $("s-max").value = String(s.max_concurrent);
  $("s-conn").value = String(s.connections);
  $("s-limit").value = s.speed_limit;
  $("s-quality").value = s.default_quality;
  $("s-cookies").checked = s.use_chrome_cookies;
  refreshAbout(lastState);
  $("settings").showModal();
});

$("s-pick").addEventListener("click", async () => {
  try {
    const r = await api("/api/pick-folder", {});
    if (r.path) $("s-dir").value = r.path;
  } catch (err) { toast(err.message, true); }
});

$("s-update").addEventListener("click", async () => {
  try { await api("/api/update-ytdlp", {}); $("update-log").textContent = "Updating…"; } catch (err) { toast(err.message, true); }
});

$("s-save").addEventListener("click", async () => {
  try {
    await api("/api/settings", {
      download_dir: $("s-dir").value,
      max_concurrent: Number($("s-max").value),
      connections: Number($("s-conn").value),
      speed_limit: $("s-limit").value,
      default_quality: $("s-quality").value,
      use_chrome_cookies: $("s-cookies").checked,
    });
    $("settings").close();
    toast("Settings saved");
    poll_now();
  } catch (err) {
    toast(err.message, true);
  }
});

poll();

// ---------- donate ----------
function openDonate() { if (!$("donate").open) $("donate").showModal(); }
$("btn-donate").addEventListener("click", openDonate);
if (location.hash === "#donate") openDonate();
window.addEventListener("hashchange", () => { if (location.hash === "#donate") openDonate(); });
$("donate-close").addEventListener("click", () => $("donate").close());
$("donate-copy").addEventListener("click", async () => {
  const text = $("donate-addr").textContent.trim();
  try {
    await navigator.clipboard.writeText(text);
  } catch (e) {                                     // older browsers: select the text so Cmd+C works
    const r = document.createRange(); r.selectNodeContents($("donate-addr"));
    const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
    toast("Press Cmd+C to copy the address.");
    return;
  }
  toast("Address copied. Thank you!");
});
