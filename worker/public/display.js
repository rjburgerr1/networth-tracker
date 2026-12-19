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

function change(elId, cents) {
  const e = $(elId);
  if (cents == null) { e.textContent = "–"; e.className = ""; return; }
  e.textContent = (cents > 0 ? "+" : cents < 0 ? "−" : "") + money.format(Math.abs(cents / 100));
  e.className = cents > 0 ? "up" : cents < 0 ? "down" : "";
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
    paintWeather(s.weather);
    change("today", s.change_today_cents);
    change("month", s.change_30d_cents);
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

function paintWeather(w) {
  const total = $("total");
  if (w && w.colors) {
    total.style.backgroundImage = `linear-gradient(100deg, ${w.colors[0]} 10%, ${w.colors[1]} 90%)`;
    total.classList.add("weather-tint");
    $("weather").textContent = `${w.temp_f}°F · ${w.condition} · ${w.place}`;
    $("weather").hidden = false;
  } else {
    total.style.backgroundImage = "";
    total.classList.remove("weather-tint");
    $("weather").hidden = true;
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

// Nudge the content a little every few minutes so a static image doesn't burn into the screen.
function drift() {
  const x = (Math.random() - 0.5) * 4, y = (Math.random() - 0.5) * 4;
  $("stage").style.transform = `translate(${x}vw, ${y}vh)`;
}

// Ask the browser to keep the screen on, where supported.
async function stayAwake() {
  try { if ("wakeLock" in navigator) await navigator.wakeLock.request("screen"); } catch {}
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) { stayAwake(); if (key) refresh(); } });

if (!key) {
  pair();
  stayAwake();
} else {
  refresh();
  stayAwake();
  setInterval(refresh, REFRESH_MS);
  setInterval(drift, 3 * 60 * 1000);
  // Reload once a day to pick up page updates and clear any memory build-up.
  setTimeout(() => location.reload(), 24 * 3600 * 1000);
}
