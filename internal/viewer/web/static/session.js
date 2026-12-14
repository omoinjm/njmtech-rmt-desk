// Remote session view: video (JPEG tiles or H.264 via WebCodecs), input,
// clipboard toggle, files drawer, stats, reconnect.
"use strict";

import { api, isWeb } from "./platform.js";
import { $, el, icon, show, toast, errText, fmtSize, refusalText, store } from "./ui.js";

let onLeave = () => {};
export function setOnLeave(f) { onLeave = f; }

let ws = null;
let display = 0;
let viewOnly = false;
let currentHost = null;
// Credentials are kept per host, in memory only (never written to disk), so
// reconnecting during a session doesn't ask the host user to approve again.
// Hosts we've signed into with a password are remembered (name only, in
// localStorage) so the next connect collects the password up front instead of
// provoking an approval prompt.
const credsByHost = new Map(); // host -> { password, totp }
// Password first by default. Hosts where the user chose "ask someone there
// instead" are remembered (name only, in localStorage) so those connect via an
// approval prompt rather than a password.
function askHosts() { return store.get("rmt.askHosts", []); }
function prefersApproval(host) { return askHosts().includes(host); }
function markAskHost(host) {
  const s = askHosts();
  if (!s.includes(host)) { s.push(host); store.set("rmt.askHosts", s.slice(-50)); }
}
function unmarkAskHost(host) { store.set("rmt.askHosts", askHosts().filter((h) => h !== host)); }
let sid = null;
let granted = [];
let connectedOnce = false;  // this attempt reached "hello"
let wantOpen = false;       // user hasn't left the session
let autoRetried = false;
let quietClose = false;     // the host asked for a password: the socket's close is expected
const canvas = $("screen");
const ctx2d = canvas.getContext("2d");
const held = new Set();

function status(s) { $("status").textContent = s || ""; }
function dot(state) { $("conn-dot").className = "dot " + (state || ""); }

function overlay(msg, { spin = true, retry = false, password = false } = {}) {
  const o = $("overlay");
  if (msg == null) { o.hidden = true; return; }
  o.hidden = false;
  o.classList.toggle("idle", !spin);
  $("overlay-msg").textContent = msg;
  $("overlay-retry").hidden = !retry;
  $("overlay-pw").hidden = !password;
}

function send(type, data) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type, data }));
}

// ---------- codec negotiation ----------
const H264_CODEC = "avc1.42E033"; // Constrained Baseline, level 5.1
let h264Supported = false;
let currentCodec = "tiles";
(async () => {
  try {
    if ("VideoDecoder" in window) {
      const r = await VideoDecoder.isConfigSupported({ codec: H264_CODEC, optimizeForLatency: true });
      h264Supported = !!r.supported;
    }
  } catch { h264Supported = false; }
  if (!h264Supported) $("codec").title = "This system can't decode H.264 here; JPEG tiles are used.";
})();

function codecs() {
  const v = $("codec").value;
  if (v === "crisp") return ["crisp", "tiles"];
  if (v === "auto" && h264Supported) return ["h264", "crisp", "tiles"];
  if (v === "auto") return ["crisp", "tiles"];
  return ["tiles"];
}
function videoReq() {
  send("video", { display, fps: +$("fps").value, quality: +$("quality").value, codecs: codecs() });
}

// ---------- per-host preferences & scaling ----------
const DEFAULT_PREFS = { codec: "crisp", quality: "90", fps: "30", scale: "fit", modmap: "native", clip: true, autohide: true, scrollFast: false };
function prefsKey(host) { return "rmt.prefs." + (host || ""); }
function loadPrefs(host) {
  const p = { ...DEFAULT_PREFS, ...store.get(prefsKey(host), {}) };
  $("codec").value = p.codec;
  $("quality").value = p.quality;
  $("fps").value = p.fps;
  $("scale").value = p.scale;
  $("modmap").value = p.modmap;
  $("clip").classList.toggle("on", !!p.clip);
  $("autohide-bar").checked = !!p.autohide;
  $("scroll-fast").checked = !!p.scrollFast;
  $("session").classList.toggle("autohide", !!p.autohide);
  applyScale();
}
function savePrefs() {
  if (!currentHost) return;
  store.set(prefsKey(currentHost), {
    codec: $("codec").value,
    quality: $("quality").value,
    fps: $("fps").value,
    scale: $("scale").value,
    modmap: $("modmap").value,
    clip: $("clip").classList.contains("on"),
    autohide: $("autohide-bar").checked,
    scrollFast: $("scroll-fast").checked,
  });
}

function applyScale() {
  const mode = $("scale").value;
  const stage = $("stage");
  stage.classList.toggle("fit", mode === "fit");
  stage.classList.toggle("crisp", mode === "hidpi" || mode === "raw");
  if (mode === "fit" || !canvas.width || !canvas.height) {
    canvas.style.width = "";
    canvas.style.height = "";
    return;
  }
  const dpr = mode === "hidpi" ? (window.devicePixelRatio || 1) : 1;
  canvas.style.width = Math.round(canvas.width / dpr) + "px";
  canvas.style.height = Math.round(canvas.height / dpr) + "px";
}
window.addEventListener("resize", applyScale);

// ---------- browser-mode clipboard sync (rmt-web) ----------
let lastClipText = "";
let pendingRemoteClip = null;
let clipPollTimer = null;

async function writeBrowserClipboard(text) {
  lastClipText = text;
  if (!navigator.clipboard?.writeText) { pendingRemoteClip = text; return; }
  try {
    await navigator.clipboard.writeText(text);
    pendingRemoteClip = null;
  } catch {
    pendingRemoteClip = text;
  }
}

async function flushPendingClipboard() {
  if (pendingRemoteClip == null || !navigator.clipboard?.writeText) return;
  const text = pendingRemoteClip;
  try {
    await navigator.clipboard.writeText(text);
    pendingRemoteClip = null;
  } catch { /* retry on next user gesture */ }
}

async function syncBrowserClipboard() {
  if (!isWeb || !$("clip").classList.contains("on") || !granted.includes("clipboard")) return;
  await flushPendingClipboard();
  if (!navigator.clipboard?.readText || !document.hasFocus()) return;
  try {
    const text = await navigator.clipboard.readText();
    if (text && text !== lastClipText) {
      lastClipText = text;
      send("clipboard-set", { text });
    }
  } catch { /* permission denied or unsupported without gesture */ }
}

function startBrowserClipboardPoll() {
  stopBrowserClipboardPoll();
  if (!isWeb) return;
  clipPollTimer = setInterval(async () => {
    if ($("session").hidden || !$("clip").classList.contains("on") || !document.hasFocus()) return;
    try {
      if (navigator.permissions?.query) {
        const perm = await navigator.permissions.query({ name: "clipboard-read" });
        if (perm.state !== "granted") return;
      }
      await syncBrowserClipboard();
    } catch { /* ignore */ }
  }, 400);
}

function stopBrowserClipboardPoll() {
  if (clipPollTimer) { clearInterval(clipPollTimer); clipPollTimer = null; }
  pendingRemoteClip = null;
  lastClipText = "";
}

// ---------- connect ----------
export async function connect(host) {
  currentHost = host;
  wantOpen = true;
  loadPrefs(host);
  $("auth").hidden = true;
  show("session");
  $("title").textContent = host;
  status("");
  dot("warn");
  if (ws) { const old = ws; ws = null; old.close(); }

  const creds = credsByHost.get(host) || null;
  // Password first by default: collect it up front and send it on the first
  // handshake, so the host admits us on the password alone with no prompt.
  // Hosts the user switched to "ask someone there instead" skip this and go
  // straight to an approval prompt.
  if (!creds && !prefersApproval(host)) {
    overlay(null);
    showAuth(`Enter the password for ${host}.`);
    return;
  }

  overlay(`Connecting to ${host}…`);
  viewOnly = false;
  connectedOnce = false;
  quietClose = false;

  let sock;
  try {
    sock = await api.openSocket(host);
  } catch (e) {
    overlay("Could not start the connection: " + errText(e), { spin: false, retry: true });
    return;
  }
  ws = sock;
  sock.binaryType = "arraybuffer";
  sock.onopen = () => {
    sock.send(JSON.stringify({ type: "connect", data: creds || { password: "", totp: "" } }));
    if (creds) creds.totp = ""; // one-time code: never reuse; keep the password
  };
  sock.onmessage = (ev) => {
    if (ws !== sock) return; // stale socket from a previous attempt
    if (typeof ev.data !== "string") {
      stats.bytes += ev.data.byteLength;
      const tag = new Uint8Array(ev.data, 0, 1)[0]; // 0 = JPEG tiles, 1 = H.264
      if (tag === 0) enqueueFrame(ev.data.slice(1));
      else if (tag === 1) h264Frame(ev.data);
      return;
    }
    onMessage(JSON.parse(ev.data));
  };
  sock.onclose = () => {
    if (ws !== sock) return;
    ws = null;
    dot("");
    if (quietClose) { quietClose = false; return; }
    if (!wantOpen) return;
    if (connectedOnce && !autoRetried) {
      autoRetried = true;
      overlay("Connection lost. Reconnecting…");
      setTimeout(() => { if (wantOpen && !ws) connect(currentHost); }, 1500);
      return;
    }
    if (connectedOnce) {
      overlay("Disconnected.", { spin: false, retry: true });
    } else if ($("overlay").hidden || $("overlay-retry").hidden) {
      // Never got in, and no refusal message is showing: say so.
      overlay(`Could not connect to ${currentHost}.`, { spin: false, retry: true });
    }
  };
}

function onMessage(m) {
  switch (m.type) {
    case "hello":
      connectedOnce = true;
      autoRetried = false;
      sid = m.data.sid;
      granted = m.data.granted || [];
      $("files-btn").hidden = !granted.includes("files") || !sid;
      $("clip").hidden = !granted.includes("clipboard");
      if (granted.includes("clipboard")) {
        const clipOn = $("clip").classList.contains("on");
        send("clipboard", { enabled: clipOn });
        if (isWeb && clipOn) startBrowserClipboardPoll();
      }
      status(`${{ windows: "Windows", darwin: "macOS", linux: "Linux" }[m.data.os] || m.data.os} · you are ${m.data.identity}`);
      dot("on");
      overlay(null);
      rememberRecent(currentHost);
      videoReq();
      canvas.focus();
      break;
    case "info": {
      const sel = $("display");
      sel.textContent = "";
      for (const d of m.data.displays) {
        sel.append(el("option", { value: d.index }, `${d.index + 1}: ${d.width}×${d.height}`));
      }
      sel.parentElement.hidden = m.data.displays.length < 2;
      display = m.data.current;
      sel.value = display;
      if (m.data.codec !== currentCodec || m.data.codec === "h264") {
        currentCodec = m.data.codec;
        if (currentCodec === "h264") setupDecoder(); else closeDecoder();
      }
      break;
    }
    case "cursor":
      if (m.data?.png) {
        canvas.style.cursor = `url("data:image/png;base64,${m.data.png}") ${m.data.xhot || 0} ${m.data.yhot || 0}, default`;
      }
      break;
    case "pong":
      if (typeof m.data === "number") stats.rtt = Math.max(0, Math.round(performance.now() - m.data));
      break;
    case "status":
      // The host is admitting us. If we sent a password it will admit us on
      // that alone; otherwise it's asking the person there, so offer the
      // password route instead (hosts set to "Either" accept one straight away).
      if (credsByHost.get(currentHost)?.password) {
        overlay(`Connecting to ${currentHost}…`);
      } else {
        overlay(`Connecting to ${currentHost}… If that computer asks for approval, someone there needs to click Allow.`,
          { password: true });
      }
      break;
    case "clipboard":
      if (m.error) toast(m.error, "error");
      else if (typeof m.data?.text === "string" && isWeb && $("clip").classList.contains("on")) {
        writeBrowserClipboard(m.data.text);
      }
      break;
    case "view-only":
      viewOnly = true;
      status("view only: " + m.error);
      toast("View only: " + m.error);
      break;
    case "error":
      if (m.code === "auth_required" || m.code === "auth_failed") {
        overlay(null);
        quietClose = true;
        showAuth(m.code === "auth_failed" ? refusalText(m.code) : "This computer requires a password.");
        return;
      }
      if (!connectedOnce) {
        overlay(refusalText(m.code, m.error), { spin: false, retry: true });
        autoRetried = true; // a refusal isn't a dropped connection
      } else if (m.error !== "session closed") {
        toast(m.error, "error");
      }
      break;
  }
}

// ---------- password prompt ----------
function showAuth(message) {
  $("auth-msg").textContent = message;
  $("auth-pw").value = "";
  $("auth-totp").value = "";
  $("auth").hidden = false;
  $("auth-pw").focus();
}
$("auth").onsubmit = (e) => {
  e.preventDefault();
  const pw = $("auth-pw").value;
  if (!pw) {
    // The code is a second factor on top of the password, never a sign-in on
    // its own: an empty password just drops to the approval prompt.
    $("auth-msg").textContent = "Enter the password. The authenticator code is an extra step on top of it, not a sign-in on its own.";
    $("auth-pw").focus();
    return;
  }
  credsByHost.set(currentHost, { password: pw, totp: $("auth-totp").value.trim() });
  unmarkAskHost(currentHost); // chose the password route
  connect(currentHost);
};
// "Ask someone there instead": switch this host to an approval prompt instead
// of a password, now and on later connects.
$("auth-ask").onclick = () => { markAskHost(currentHost); credsByHost.delete(currentHost); connect(currentHost); };

$("overlay-retry").onclick = () => { autoRetried = false; connect(currentHost); };
$("overlay-pw").onclick = () => {
  // Hang up (the host withdraws its approval prompt) and ask for the password.
  quietClose = true;
  if (ws) { const s = ws; ws = null; s.close(); }
  overlay(null);
  showAuth(`Enter the password for ${currentHost}.`);
};
$("overlay-cancel").onclick = () => leave();

// ---------- leaving ----------
export function leave() {
  wantOpen = false;
  closeDecoder();
  stopBrowserClipboardPoll();
  unlockKeyboard();
  currentCodec = "tiles";
  sid = null;
  stats.rtt = null;
  canvas.style.cursor = "";
  $("keys-menu").hidden = true;
  $("bar").classList.remove("menu-open");
  $("clip-modal").hidden = true;
  $("files").hidden = true;
  $("files-btn").classList.remove("on");
  $("transfers").textContent = "";
  transfers.clear();
  // Keep the per-host password in memory for this session so reconnecting
  // doesn't re-prompt; it is never written to disk and is gone on reload.
  $("auth").hidden = true;
  overlay(null);
  releaseAll();
  if (ws) { const s = ws; ws = null; s.close(); }
  ctx2d.clearRect(0, 0, canvas.width, canvas.height);
  onLeave();
}
$("disconnect").onclick = leave;

// ---------- toolbar ----------
$("display").onchange = (e) => { display = +e.target.value; videoReq(); };
$("quality").onchange = () => { savePrefs(); videoReq(); };
$("fps").onchange = () => { savePrefs(); videoReq(); };
$("codec").onchange = () => { savePrefs(); videoReq(); };
$("scale").onchange = () => { savePrefs(); applyScale(); canvas.focus(); };
$("modmap").onchange = () => { releaseAll(); savePrefs(); canvas.focus(); };
$("autohide-bar").onchange = () => {
  $("session").classList.toggle("autohide", $("autohide-bar").checked);
  savePrefs();
};
$("scroll-fast").onchange = () => { savePrefs(); };
$("clip").onclick = (e) => {
  const on = e.currentTarget.classList.toggle("on");
  savePrefs();
  send("clipboard", { enabled: on });
  if (isWeb) {
    if (on) startBrowserClipboardPoll();
    else stopBrowserClipboardPoll();
  }
  toast(on ? "Clipboard sync on" : "Clipboard sync off");
};
$("full").onclick = () => api.toggleFullscreen().catch(() => {});
$("stats-btn").onclick = (e) => {
  const on = e.currentTarget.classList.toggle("on");
  $("stats").hidden = !on;
  if (on && ws) send("ping", performance.now());
};

// ---------- quick shortcuts & manual clipboard modal ----------
function toggleKeysMenu(force) {
  const m = $("keys-menu");
  const open = force !== undefined ? force : m.hidden;
  m.hidden = !open;
  $("bar").classList.toggle("menu-open", open);
}
$("keys-btn").onclick = (e) => { e.stopPropagation(); toggleKeysMenu(); };
document.addEventListener("click", (e) => {
  if (!$("keys-menu").hidden && !$("keys-wrap").contains(e.target)) toggleKeysMenu(false);
});
for (const btn of $("keys-menu").querySelectorAll("button[data-combo]")) {
  btn.onclick = () => {
    const codes = btn.dataset.combo.split("+");
    for (const c of codes) input({ t: "keydown", code: c });
    for (let i = codes.length - 1; i >= 0; i--) input({ t: "keyup", code: codes[i] });
    toggleKeysMenu(false);
    canvas.focus();
  };
}
$("clip-push").onclick = async () => {
  toggleKeysMenu(false);
  if (navigator.clipboard?.readText) {
    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        lastClipText = text;
        send("clipboard-set", { text });
        toast("Clipboard sent to host");
        canvas.focus();
        return;
      }
    } catch { /* fall through to modal */ }
  }
  $("clip-text").value = "";
  $("clip-modal").hidden = false;
  $("clip-text").focus();
};
$("clip-modal").onsubmit = (e) => {
  e.preventDefault();
  const text = $("clip-text").value;
  $("clip-modal").hidden = true;
  if (text) {
    lastClipText = text;
    send("clipboard-set", { text });
    toast("Clipboard sent to host");
  }
  canvas.focus();
};
$("clip-cancel").onclick = () => { $("clip-modal").hidden = true; canvas.focus(); };

// ---------- fullscreen keyboard lock ----------
function lockKeyboard() {
  navigator.keyboard?.lock?.([
    "Escape", "KeyW", "KeyT", "KeyN", "KeyR", "KeyL",
    "Tab", "AltLeft", "AltRight", "MetaLeft", "MetaRight",
  ]).catch(() => {});
}
function unlockKeyboard() {
  try { navigator.keyboard?.unlock?.(); } catch { /* ignore */ }
}
document.addEventListener("fullscreenchange", () => {
  const fs = !!document.fullscreenElement;
  $("session").classList.toggle("is-fullscreen", fs);
  if (fs) lockKeyboard(); else unlockKeyboard();
});

// ---------- stats ----------
const stats = { frames: 0, bytes: 0, rtt: null };
setInterval(() => {
  if (!$("stats").hidden) {
    const codecName = { h264: "H.264", crisp: "Crisp PNG", tiles: "JPEG tiles" }[currentCodec] || currentCodec;
    const rttLine = stats.rtt != null ? `  RTT ${stats.rtt} ms` : "";
    $("stats").textContent =
      `${canvas.width}×${canvas.height}  ${codecName}\n` +
      `${stats.frames} fps  ${(stats.bytes * 8 / 1e6).toFixed(2)} Mbit/s${rttLine}`;
    if (ws && ws.readyState === WebSocket.OPEN) send("ping", performance.now());
  }
  stats.frames = 0;
  stats.bytes = 0;
}, 1000);

// ---------- recent ----------
function rememberRecent(host) {
  const r = store.get("rmt.recent", []).filter((h) => h !== host);
  r.unshift(host);
  store.set("rmt.recent", r.slice(0, 6));
}

// ---------- files ----------
const transfers = new Map(); // id -> li

async function loadFiles() {
  const ul = $("file-list");
  if (!sid) return;
  ul.textContent = "";
  ul.append(el("li", { class: "empty" }, "Loading…"));
  try {
    const l = await api.listFiles(sid);
    $("files-dir").textContent = l.dir;
    ul.textContent = "";
    if (!l.files || !l.files.length) {
      ul.append(el("li", { class: "empty" }, "Empty. Files you send appear here."));
      return;
    }
    for (const f of l.files) {
      const dl = el("button", { class: "icon", type: "button", title: "Save to this computer",
        onclick: () => api.download(sid, f.name).catch((e) => toast(errText(e), "error")) }, icon("download"));
      ul.append(el("li", {}, el("span", { class: "name" }, f.name), dl, el("span", { class: "sub" }, fmtSize(f.size))));
    }
  } catch (e) {
    ul.textContent = "";
    ul.append(el("li", { class: "empty" }, "Error: " + errText(e)));
  }
}

api.onTransfer((t) => {
  let li = transfers.get(t.id);
  if (!li) {
    li = el("li", {}, el("span", { class: "name" }), el("span", { class: "sub" }), el("div", { class: "bar" }, el("i")));
    transfers.set(t.id, li);
    $("transfers").prepend(li);
    $("files").hidden = false;
    $("files-btn").classList.add("on");
  }
  const [name, sub, bar] = li.children;
  name.textContent = (t.dir === "up" ? "↑ " : "↓ ") + t.name;
  const pct = t.total ? Math.min(100, (t.done / t.total) * 100) : 0;
  if (bar && bar.firstChild) bar.firstChild.style.width = pct + "%";
  if (t.state === "active") {
    sub.textContent = `${fmtSize(t.done)} / ${fmtSize(t.total || 0)}`;
  } else if (t.state === "ok") {
    sub.textContent = "✓ verified";
    bar?.remove();
    if (t.dir === "up") loadFiles();
  } else {
    sub.textContent = "failed";
    bar?.remove();
    li.append(el("span", { class: "err" }, t.error || "failed"));
  }
});

$("files-btn").onclick = (e) => {
  const p = $("files");
  p.hidden = !p.hidden;
  e.currentTarget.classList.toggle("on", !p.hidden);
  if (!p.hidden) loadFiles();
};
$("files-close").onclick = () => { $("files").hidden = true; $("files-btn").classList.remove("on"); };
$("files-refresh").onclick = loadFiles;
$("upload-btn").onclick = () => {
  if (sid) Promise.resolve(api.pickAndUpload(sid)).catch((e) => toast(errText(e), "error"));
};

function canDrop() { return sid && granted.includes("files") && !$("session").hidden; }

if (api.onFileDrop) {
  // App: the OS delivers dropped files as paths.
  api.onFileDrop((paths) => { if (canDrop() && paths?.length) api.uploadPaths(sid, paths); });
  const stage = $("stage");
  stage.addEventListener("dragover", (e) => { if (canDrop()) { e.preventDefault(); $("drop").hidden = false; } });
  stage.addEventListener("dragleave", () => { $("drop").hidden = true; });
  stage.addEventListener("drop", () => { $("drop").hidden = true; });
} else {
  const stage = $("stage");
  let depth = 0;
  stage.addEventListener("dragenter", (e) => {
    if (!canDrop() || !e.dataTransfer.types.includes("Files")) return;
    e.preventDefault(); depth++; $("drop").hidden = false;
  });
  stage.addEventListener("dragover", (e) => { if (!$("drop").hidden) e.preventDefault(); });
  stage.addEventListener("dragleave", () => { if (--depth <= 0) { depth = 0; $("drop").hidden = true; } });
  stage.addEventListener("drop", (e) => {
    if ($("drop").hidden) return;
    e.preventDefault(); depth = 0; $("drop").hidden = true;
    api.uploadFiles(sid, e.dataTransfer.files);
  });
}

// ---------- video: JPEG tiles ----------
// Frame: u16 w | u16 h | u16 n | n × (u16 x | u16 y | u16 w | u16 h | u32 len | jpeg)
let chain = Promise.resolve();
let pending = 0;
let needKeyframe = false;
function enqueueFrame(buf) {
  // Drop frames if decoding falls behind (bounded latency); a dropped delta
  // frame could leave stale tiles, so ask for a full frame afterwards.
  if (pending > 8) { needKeyframe = true; return; }
  pending++;
  chain = chain.then(() => drawFrame(buf)).catch(() => {}).finally(() => {
    pending--;
    if (needKeyframe && pending === 0) { needKeyframe = false; videoReq(); }
  });
}

async function drawFrame(buf) {
  const v = new DataView(buf);
  const w = v.getUint16(0), h = v.getUint16(2), n = v.getUint16(4);
  if (w !== canvas.width || h !== canvas.height) {
    canvas.width = w; canvas.height = h;
    applyScale();
  }
  let off = 6;
  const jobs = [];
  for (let i = 0; i < n; i++) {
    const x = v.getUint16(off), y = v.getUint16(off + 2);
    const len = v.getUint32(off + 8);
    const slice = new Uint8Array(buf, off + 12, len);
    const mime = slice[0] === 0x89 ? "image/png" : "image/jpeg";
    const blob = new Blob([slice], { type: mime });
    off += 12 + len;
    jobs.push(createImageBitmap(blob).then((bmp) => ({ x, y, bmp })));
  }
  for (const { x, y, bmp } of await Promise.all(jobs)) {
    ctx2d.drawImage(bmp, x, y);
    bmp.close();
  }
  stats.frames++;
}

// ---------- video: H.264 via WebCodecs ----------
// Message: u8 tag | u8 flags (1 = key) | u16 w | u16 h | Annex B access unit
let decoder = null, needKey = true, keyRequested = false, chunkTs = 0;

function setupDecoder() {
  closeDecoder();
  decoder = new VideoDecoder({
    output: (frame) => {
      if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
        canvas.width = frame.displayWidth;
        canvas.height = frame.displayHeight;
        applyScale();
      }
      ctx2d.drawImage(frame, 0, 0);
      frame.close();
      stats.frames++;
    },
    error: (e) => {
      console.warn("decoder error", e);
      setupDecoder();
      requestKey();
    },
  });
  decoder.configure({ codec: H264_CODEC, optimizeForLatency: true });
  needKey = true;
}

function closeDecoder() {
  if (decoder && decoder.state !== "closed") decoder.close();
  decoder = null;
}

function requestKey() {
  if (keyRequested) return;
  keyRequested = true;
  needKey = true;
  videoReq(); // any request makes the host send an IDR frame
}

function h264Frame(buf) {
  if (!decoder || decoder.state !== "configured") return;
  const key = new Uint8Array(buf, 1, 1)[0] === 1;
  if (key) keyRequested = false;
  if (needKey && !key) return;
  if (decoder.decodeQueueSize > 4) { requestKey(); return; }
  needKey = false;
  decoder.decode(new EncodedVideoChunk({
    type: key ? "key" : "delta",
    timestamp: (chunkTs++) * 1000,
    data: new Uint8Array(buf, 6),
  }));
}

// ---------- input ----------
function norm(e) {
  const r = canvas.getBoundingClientRect();
  return {
    x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)),
    y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)),
  };
}
function input(ev) { if (!viewOnly) send("input", ev); }

let lastMove = null, moveQueued = false;
canvas.addEventListener("mousemove", (e) => {
  lastMove = norm(e);
  if (!moveQueued) {
    moveQueued = true;
    requestAnimationFrame(() => { moveQueued = false; input({ t: "move", d: display, ...lastMove }); });
  }
});
canvas.addEventListener("mousedown", (e) => {
  e.preventDefault();
  canvas.focus();
  syncBrowserClipboard();
  input({ t: "move", d: display, ...norm(e) });
  input({ t: "down", b: e.button });
});
canvas.addEventListener("mouseup", (e) => { e.preventDefault(); input({ t: "up", b: e.button }); });
canvas.addEventListener("contextmenu", (e) => e.preventDefault());

let wheelAccX = 0, wheelAccY = 0;
canvas.addEventListener("wheel", (e) => {
  e.preventDefault();
  const base = $("scroll-fast").checked ? 1 / 28 : 1 / 48;
  const scale = e.deltaMode === 1 ? 1 : e.deltaMode === 2 ? 10 : base;
  wheelAccX += e.deltaX * scale;
  wheelAccY += e.deltaY * scale;
  const dx = Math.trunc(wheelAccX), dy = Math.trunc(wheelAccY);
  if (dx || dy) { wheelAccX -= dx; wheelAccY -= dy; input({ t: "wheel", dx, dy }); }
}, { passive: false });

function mapKeyCode(code) {
  const mode = $("modmap").value;
  if (mode === "cmd-ctrl") {
    if (code === "MetaLeft") return "ControlLeft";
    if (code === "MetaRight") return "ControlRight";
  } else if (mode === "ctrl-cmd") {
    if (code === "ControlLeft") return "MetaLeft";
    if (code === "ControlRight") return "MetaRight";
  }
  return code;
}

function onKey(e, down) {
  if ($("session").hidden || document.activeElement !== canvas) return;
  e.preventDefault();
  if (down) flushPendingClipboard();
  const code = mapKeyCode(e.code);
  if (down) held.add(code); else held.delete(code);
  input({ t: down ? "keydown" : "keyup", code });
}
document.addEventListener("keydown", (e) => onKey(e, true));
document.addEventListener("keyup", (e) => onKey(e, false));
window.addEventListener("focus", () => { if (!$("session").hidden) syncBrowserClipboard(); });
document.addEventListener("copy", () => { if (!$("session").hidden) setTimeout(syncBrowserClipboard, 50); });
document.addEventListener("cut", () => { if (!$("session").hidden) setTimeout(syncBrowserClipboard, 50); });

function releaseAll() {
  for (const code of held) input({ t: "keyup", code });
  held.clear();
}
window.addEventListener("blur", releaseAll);
canvas.addEventListener("blur", releaseAll);
