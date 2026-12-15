// Full-screen wall display. It reads only the headline totals, with a widget key.
// The key arrives in the URL fragment (#k=nwt_...), which browsers never send to
// the server; it is saved in this browser and then removed from the address bar.

const KEY = "nw.displayKey";
const REFRESH_MS = 5 * 60 * 1000;
const $ = (id) => document.getElementById(id);

const m = location.hash.match(/k=(nwt_[A-Za-z0-9_-]+)/);
if (m) {
  localStorage.setItem(KEY, m[1]);
  history.replaceState(null, "", location.pathname);
}
const key = localStorage.getItem(KEY);

let money = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 0 });
function useCurrency(code) {
  try { money = new Intl.NumberFormat(undefined, { style: "currency", currency: code, maximumFractionDigits: 0 }); } catch {}
}

async function get(path) {
  const res = await fetch(path, { headers: { Authorization: `Bearer ${key}` }, cache: "no-store" });
  if (res.status === 401) {
    const err = new Error("unauthorized");
    err.unauthorized = true;
    throw err;
  }
  if (!res.ok) throw new Error(String(res.status));
  return res.json();
}

function change(id, value) {
  const el = $(id);
  el.textContent = (value > 0 ? "+" : value < 0 ? "−" : "") + money.format(Math.abs(value));
  el.className = value > 0 ? "up" : value < 0 ? "down" : "";
}

function drawChart(points) {
  const svg = $("chart");
  if (points.length < 2) { svg.replaceChildren(); return; }
  const vals = points.map((p) => p.net_worth);
  const min = Math.min(...vals), max = Math.max(...vals);
  const span = max - min || 1;
  const d = vals.map((v, i) => `${i ? "L" : "M"}${((i / (vals.length - 1)) * 1000).toFixed(1)},${(210 - ((v - min) / span) * 200).toFixed(1)}`).join("");
  const ns = "http://www.w3.org/2000/svg";
  const area = document.createElementNS(ns, "path");
  area.setAttribute("class", "area");
  area.setAttribute("d", `${d}L1000,220L0,220Z`);
  const line = document.createElementNS(ns, "path");
  line.setAttribute("class", "line");
  line.setAttribute("d", d);
  svg.replaceChildren(area, line);
}

function warning(s) {
  const parts = [];
  if (s.connection_problems) parts.push(`${s.connection_problems} bank connection${s.connection_problems > 1 ? "s need" : " needs"} attention`);
  if (s.stale_accounts) parts.push(`${s.stale_accounts} account${s.stale_accounts > 1 ? "s haven't" : " hasn't"} updated in a few days`);
  return parts.length ? `⚠ ${parts.join(" · ")}` : "";
}

let lastOk = 0;

async function refresh() {
  try {
    const [s, hist] = await Promise.all([get("/api/widget/summary"), get(`/api/widget/history?days=90&tz=${encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC")}`)]);
    useCurrency(s.currency);
    $("total").textContent = money.format(s.net_worth);
    change("today", s.change_day);
    change("month", s.change_month);
    // Start the chart at the first day with any balance, not a run of zeros.
    const first = hist.points.findIndex((p) => p.net_worth !== 0);
    drawChart(first < 0 ? [] : hist.points.slice(first));
    const w = warning(s);
    $("warning").hidden = !w;
    $("warning").textContent = w;
    $("updated").textContent = s.last_synced_at
      ? `Synced ${new Date(s.last_synced_at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}` : "";
    lastOk = Date.now();
    $("stage").classList.remove("dim");
  } catch (err) {
    if (err.unauthorized) { localStorage.removeItem(KEY); showPair(); return; }
    // Keep showing the last numbers; fade them once they're 30 minutes old.
    if (Date.now() - lastOk > 30 * 60 * 1000) $("stage").classList.add("dim");
  }
}

function showPair() { $("stage").hidden = true; $("pair").hidden = false; }

// Nudge the content a little every few minutes so a static image doesn't burn into the screen.
function drift() {
  const x = (Math.random() - 0.5) * 4, y = (Math.random() - 0.5) * 4;
  $("stage").style.transform = `translate(${x}vw, ${y}vh)`;
}

// Keep the screen on where the browser allows it. The lock drops when the tab is hidden.
async function stayAwake() {
  try { if ("wakeLock" in navigator) await navigator.wakeLock.request("screen"); } catch {}
}

if (!key) {
  showPair();
} else {
  $("stage").hidden = false;
  document.addEventListener("visibilitychange", () => { if (!document.hidden) { stayAwake(); refresh(); } });
  refresh();
  stayAwake();
  setInterval(refresh, REFRESH_MS);
  setInterval(drift, 3 * 60 * 1000);
  // Reload once a day to pick up app updates.
  setTimeout(() => location.reload(), 24 * 3600 * 1000);
}
