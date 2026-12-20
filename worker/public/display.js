"use strict";
// Full-screen wall display. It gets its read key in one of two ways, then keeps it in this
// browser's storage:
// - It shows a code. The screen makes its own key, which starts working when the code is
//   entered in the admin page.
// - The key arrives in the URL fragment (never sent to the server) and is removed from the address bar.

const KEY = "nw.displayKey";
const PENDING = "nw.pendingKey";
const POLL_MS = 4000;
const MAX_CODES = 3; // then wait for a tap, so a forgotten screen stops asking
const REFRESH_MS = 5 * 60 * 1000;
const $ = (id) => document.getElementById(id);
const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });

const m = location.hash.match(/k=(nwk_[A-Za-z0-9_-]+)/);
if (m) {
  localStorage.setItem(KEY, m[1]);
  history.replaceState(null, "", location.pathname);
}
const key = localStorage.getItem(KEY);

// Graded colors (optional): the hue follows the size of the change against net worth, from deep red
// through orange for losses and yellow-green to deep green for gains. 1% in a day, or 5% in 30 days,
// is the strongest; smaller changes fade on a log scale spanning two powers of ten.
function gradeHue(v, max) {
  if (!v || !(max > 0)) return 55;
  const t = Math.min(1, Math.max(0, 1 + Math.log10(Math.abs(v) / max) / 2));
  return v > 0 ? 70 + 70 * t : 35 - 35 * t;
}

function change(elId, cents, max) {
  const e = $(elId);
  if (cents == null) { e.textContent = "–"; e.className = ""; return; }
  e.textContent = (cents > 0 ? "+" : cents < 0 ? "−" : "") + money.format(Math.abs(cents / 100));
  e.className = cents > 0 ? "up" : cents < 0 ? "down" : "";
  e.style.setProperty("--hue", gradeHue(cents, max));
}

function drawChart(history) {
  const svg = $("chart");
  if (history.length < 2) { svg.replaceChildren(); return; }
  const vals = history.map((h) => h[1]);
  const min = Math.min(...vals), max = Math.max(...vals);
  const span = max - min || 1;
  const pts = vals.map((v, i) => [(i / (vals.length - 1)) * 1000, 210 - ((v - min) / span) * 200]);
  const d = pts.map((p, i) => (i ? "L" : "M") + p[0].toFixed(1) + "," + p[1].toFixed(1)).join("");
  const ns = "http://www.w3.org/2000/svg";
  const area = document.createElementNS(ns, "path");
  area.setAttribute("class", "area");
  area.setAttribute("d", d + "L1000,220L0,220Z");
  const line = document.createElementNS(ns, "path");
  line.setAttribute("class", "line");
  line.setAttribute("d", d);
  const moved = vals[vals.length - 1] - vals[0];
  svg.setAttribute("class", moved > 0 ? "rise" : moved < 0 ? "fall" : "");
  svg.replaceChildren(area, line);
}

// Leaves out the admin cookie, so the answer depends only on whether this key works.
function getSummary(readKey) {
  return fetch("/api/summary", { headers: { Authorization: "Bearer " + readKey }, cache: "no-store", credentials: "omit" });
}

let lastOk = 0;

async function refresh() {
  try {
    const res = await getSummary(key);
    if (res.status === 401) { localStorage.removeItem(KEY); location.reload(); return; }
    if (!res.ok) throw new Error(String(res.status));
    const s = await res.json();
    $("total").textContent = money.format(s.total_cents / 100);
    change("today", s.change_today_cents, Math.abs(s.total_cents) * 0.01);
    change("month", s.change_30d_cents, Math.abs(s.total_cents) * 0.05);
    drawChart(s.history);
    $("warning").hidden = !s.warnings.length;
    $("warning").textContent = s.warnings.length ? "⚠ " + s.warnings[0] + (s.warnings.length > 1 ? ` (+${s.warnings.length - 1} more)` : "") : "";
    $("updated").textContent = s.last_sync_ok ? "Balances synced " + new Date(s.last_sync_ok * 1000).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "";
    lastOk = Date.now();
    $("stage").classList.remove("dim");
  } catch {
    // Keep showing the last numbers; fade them if they get old.
    if (Date.now() - lastOk > 30 * 60 * 1000) $("stage").classList.add("dim");
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pendingKey() {
  let k = localStorage.getItem(PENDING);
  if (!k) {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    k = "nwk_" + btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    localStorage.setItem(PENDING, k);
  }
  return k;
}

async function sha256Hex(s) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** True once the code was entered in the admin page; the page then reloads as a paired display. */
async function finishIfApproved(k) {
  try { if (!(await getSummary(k)).ok) return false; } catch { return false; }
  localStorage.setItem(KEY, k);
  localStorage.removeItem(PENDING);
  location.reload();
  return true;
}

async function pair() {
  $("stage").hidden = true; $("pair").hidden = false;
  $("admin-address").textContent = location.host;
  $("new-code").hidden = true;
  $("pair-status").textContent = "";
  const k = pendingKey();
  try {
    if (await finishIfApproved(k)) return; // approved while this page was closed
    for (let i = 0; i < MAX_CODES; i++) {
      const res = await fetch("/api/pair/start", {
        method: "POST", headers: { "Content-Type": "application/json" }, credentials: "omit",
        body: JSON.stringify({ key_hash: await sha256Hex(k) }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Couldn't get a code.");
      $("code").textContent = data.code.slice(0, 3) + " " + data.code.slice(3);
      const end = Date.now() + data.expires_in * 1000;
      while (Date.now() < end) {
        await sleep(POLL_MS);
        if (await finishIfApproved(k)) return;
      }
    }
    $("pair-status").textContent = "The code expired.";
  } catch (e) {
    $("pair-status").textContent = e instanceof TypeError ? "Can't reach the server. Check the Wi-Fi." : e.message;
  }
  $("code").textContent = "–";
  $("new-code").hidden = false;
}
$("new-code").addEventListener("click", pair);

// Ask the browser to keep the screen on, where supported.
async function stayAwake() {
  try { if ("wakeLock" in navigator) await navigator.wakeLock.request("screen"); } catch {}
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) { stayAwake(); if (key) refresh(); } });

// Per-screen layout: size, rotation and which parts to show. Kept in this browser only, so each
// screen can be set up for where it hangs. Tap the screen (or press S) to change it.
const LAYOUT = "nw.layout";
const DEFAULT_LAYOUT = { scale: 100, rotation: 0, hide: [], colors: "simple" };

function loadLayout() {
  try { return { ...DEFAULT_LAYOUT, ...JSON.parse(localStorage.getItem(LAYOUT) || "{}") }; }
  catch { return { ...DEFAULT_LAYOUT }; }
}
let layout = loadLayout();

function applyLayout() {
  const root = document.documentElement;
  const scale = Math.min(150, Math.max(50, Number(layout.scale) || 100));
  const rot = [0, 90, 180, 270].includes(layout.rotation) ? layout.rotation : 0;
  root.style.setProperty("--scale", String(scale / 100));
  root.style.setProperty("--rot", rot + "deg");
  root.classList.toggle("sideways", rot === 90 || rot === 270);
  for (const el of document.querySelectorAll("[data-part]")) el.classList.toggle("off", layout.hide.includes(el.dataset.part));
  $("scale").value = scale;
  $("scale-value").textContent = scale + "%";
  $("rotation-value").textContent = rot + "°";
  for (const c of document.querySelectorAll("#parts input")) c.checked = !layout.hide.includes(c.value);
  const colors = layout.colors === "graded" ? "graded" : "simple";
  root.classList.toggle("graded", colors === "graded");
  for (const c of document.querySelectorAll("#colors input")) c.checked = c.value === colors;
}

function saveLayout(changes) {
  layout = { ...layout, ...changes };
  localStorage.setItem(LAYOUT, JSON.stringify(layout));
  applyLayout();
  idleClose();
}

let closeTimer = 0;
function idleClose() { // a panel left open would otherwise sit on the wall forever
  clearTimeout(closeTimer);
  closeTimer = setTimeout(closeSettings, 60 * 1000);
}
function openSettings() {
  $("settings").hidden = false;
  document.documentElement.classList.add("setting");
  idleClose();
}
function closeSettings() {
  clearTimeout(closeTimer);
  $("settings").hidden = true;
  document.documentElement.classList.remove("setting");
}

const nudgeScale = (d) => saveLayout({ scale: Math.min(150, Math.max(50, Number($("scale").value) + d)) });
$("scale").addEventListener("input", (e) => saveLayout({ scale: Number(e.target.value) }));
$("scale-down").addEventListener("click", () => nudgeScale(-5));
$("scale-up").addEventListener("click", () => nudgeScale(5));
$("rotate").addEventListener("click", () => saveLayout({ rotation: ((Number(layout.rotation) || 0) + 90) % 360 }));
$("parts").addEventListener("change", () => {
  saveLayout({ hide: [...document.querySelectorAll("#parts input")].filter((c) => !c.checked).map((c) => c.value) });
});
$("colors").addEventListener("change", (e) => saveLayout({ colors: e.target.value }));
$("settings-reset").addEventListener("click", () => saveLayout({ ...DEFAULT_LAYOUT }));
$("settings-done").addEventListener("click", closeSettings);
$("settings").addEventListener("click", (e) => e.stopPropagation());
let gearTimer = 0;
function showGear(ms) {
  $("settings-open").classList.add("show");
  document.documentElement.classList.add("gear-on");
  clearTimeout(gearTimer);
  gearTimer = setTimeout(() => {
    $("settings-open").classList.remove("show");
    document.documentElement.classList.remove("gear-on");
  }, ms);
}
$("settings-open").addEventListener("click", openSettings);
document.addEventListener("pointermove", (e) => { if (e.pointerType === "mouse") showGear(4000); });
// A tap anywhere opens the panel; the button is there so people can see that it exists.
document.addEventListener("click", (e) => {
  if (e.target.closest("button")) return; // e.g. "Get a New Code"
  if ($("settings").hidden) openSettings(); else closeSettings();
});
showGear(20000);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeSettings();
  else if ((e.key === "s" || e.key === "S") && $("settings").hidden) openSettings();
});
applyLayout();

if (!key) {
  pair();
  stayAwake();
} else {
  refresh();
  stayAwake();
  setInterval(refresh, REFRESH_MS);
  // Reload once a day to pick up page updates and clear any memory build-up.
  setTimeout(() => location.reload(), 24 * 3600 * 1000);
}
