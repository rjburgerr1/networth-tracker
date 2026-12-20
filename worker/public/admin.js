"use strict";

const $ = (id) => document.getElementById(id);
const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const fmt = (cents) => money.format(cents / 100);
const signed = (cents) => (cents > 0 ? "+" : "") + fmt(cents);
const cls = (n) => (n < 0 ? "neg" : "pos");

async function call(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
    credentials: "same-origin",
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== "/api/login") { showLogin(); throw new Error("Please sign in."); }
  if (!res.ok) throw new Error(data.error || data.message || `Request failed (${res.status}).`);
  return data;
}

function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") e.className = v; else if (k.startsWith("on")) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v);
  }
  for (const k of kids) if (k != null) e.append(k);
  return e;
}

function status(msg) { $("status").hidden = !msg; $("status").textContent = msg || ""; }

async function guarded(fn) {
  try { status(""); await fn(); } catch (e) { status(e.message); }
}

function showLogin() { $("app").hidden = true; $("login").hidden = false; $("password").focus(); }

// One section shows at a time. The open tab is kept in the address, so a reload stays on it.
const tabs = [...document.querySelectorAll('[role="tab"]')];

function showTab(tab) {
  for (const t of tabs) {
    const on = t === tab;
    t.setAttribute("aria-selected", String(on));
    t.tabIndex = on ? 0 : -1;
    $(t.getAttribute("aria-controls")).hidden = !on;
  }
}

function openTab(tab) {
  showTab(tab);
  history.replaceState(null, "", "#" + tab.id.slice(4));
}

function tabFromAddress() {
  showTab(tabs.find((t) => "#" + t.id.slice(4) === location.hash) || tabs[0]);
}

tabs.forEach((tab, i) => {
  tab.addEventListener("click", () => openTab(tab));
  tab.addEventListener("keydown", (ev) => {
    const to = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: tabs.length - 1 }[ev.key];
    if (to === undefined) return;
    ev.preventDefault();
    const next = tabs[(to + tabs.length) % tabs.length];
    openTab(next);
    next.focus();
  });
});
window.addEventListener("hashchange", tabFromAddress);
tabFromAddress();

async function load() {
  let s;
  try { s = await call("GET", "/api/state"); } catch { return; }
  $("login").hidden = true; $("app").hidden = false;
  const sum = s.summary;

  $("total").textContent = fmt(sum.total_cents);
  $("total").className = "total " + cls(sum.total_cents);
  const parts = [];
  if (sum.change_today_cents != null) parts.push("Today " + signed(sum.change_today_cents));
  if (sum.change_30d_cents != null) parts.push("30 days " + signed(sum.change_30d_cents));
  parts.push(sum.last_sync_ok ? "synced " + new Date(sum.last_sync_ok * 1000).toLocaleString() : "not synced yet");
  $("changes").textContent = parts.join(" · ");
  $("warnings").replaceChildren(...sum.warnings.map((w) => el("li", {}, "⚠ " + w)));

  const acc = $("accounts");
  acc.replaceChildren();
  if (!s.accounts.length) acc.append(el("li", { class: "muted" }, "No accounts yet. Connect your bank in the SimpleFIN tab."));
  for (const a of s.accounts) {
    const v = a.flipped ? -a.balance_cents : a.balance_cents;
    const notes = [a.org, a.foreign ? a.currency + " (left out)" : "", a.balance_date ? "as of " + new Date(a.balance_date * 1000).toLocaleDateString() : ""].filter(Boolean).join(" · ");
    acc.append(el("li", { class: a.excluded || a.foreign ? "off" : "" },
      el("span", { class: "name" }, a.name, el("small", {}, notes)),
      el("span", { class: "amt " + cls(v) }, a.foreign ? `${(a.balance_cents / 100).toLocaleString()}` : fmt(v)),
      el("button", { type: "button", onclick: () => guarded(async () => { await call("PATCH", `/api/accounts/${encodeURIComponent(a.id)}`, { excluded: !a.excluded }); load(); }) }, a.excluded ? "Include" : "Exclude"),
      el("button", { type: "button", onclick: () => guarded(async () => { await call("PATCH", `/api/accounts/${encodeURIComponent(a.id)}`, { flipped: !a.flipped }); load(); }) }, a.flipped ? "Unflip" : "Flip"),
    ));
  }

  const man = $("manual");
  man.replaceChildren();
  for (const m of s.manual) {
    man.append(el("li", {},
      el("span", { class: "name" }, m.name),
      el("span", { class: "amt " + cls(m.amount_cents) }, fmt(m.amount_cents)),
      el("button", { type: "button", onclick: () => guarded(async () => {
        const amount = prompt(`New amount for "${m.name}"`, (m.amount_cents / 100).toFixed(2));
        if (amount == null) return;
        await call("PATCH", `/api/manual/${m.id}`, { name: m.name, amount }); load();
      }) }, "Edit"),
      el("button", { type: "button", onclick: () => guarded(async () => {
        if (!confirm(`Remove "${m.name}"?`)) return;
        await call("DELETE", `/api/manual/${m.id}`); load();
      }) }, "Remove"),
    ));
  }

  const keys = $("keys");
  keys.replaceChildren();
  for (const k of s.keys) {
    keys.append(el("li", {},
      el("span", { class: "name" }, k.name, el("small", {}, k.last_used_at ? "last used " + new Date(k.last_used_at * 1000).toLocaleString() : "never used")),
      el("button", { type: "button", onclick: () => guarded(async () => {
        if (!confirm(`Remove the key for "${k.name}"? That device stops updating.`)) return;
        await call("DELETE", `/api/keys/${k.id}`); load();
      }) }, "Remove"),
    ));
  }

  $("conn-state").textContent = s.connected
    ? (s.connected_via_secret ? "Connected through the SIMPLEFIN_ACCESS_URL secret." : "Connected. The access URL is stored encrypted on your Worker.")
    : "Not connected.";
  $("disconnect").hidden = !s.connected || s.connected_via_secret;
  $("sync").disabled = !s.connected;

  $("log").replaceChildren(...s.log.map((l) =>
    el("li", {}, el("span", { class: "name" }, (l.ok ? "✓ " : "✗ ") + l.message, el("small", {}, new Date(l.at * 1000).toLocaleString())))));
}

function showPassword(show) {
  $("password").type = show ? "text" : "password";
  $("show-password").textContent = show ? "Hide" : "Show";
  $("show-password").setAttribute("aria-label", show ? "Hide password" : "Show password");
}
$("show-password").addEventListener("click", () => showPassword($("password").type === "password"));

$("login-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  $("login-error").textContent = "";
  showPassword(false);
  try {
    await call("POST", "/api/login", { password: $("password").value });
    $("password").value = "";
    await load();
  } catch (e) { $("login-error").textContent = e.message; }
});

$("logout").addEventListener("click", () => guarded(async () => { await call("POST", "/api/logout"); showLogin(); }));

$("sync").addEventListener("click", () => guarded(async () => {
  $("sync").disabled = true;
  try { const r = await call("POST", "/api/sync"); status(r.ok ? "" : r.message); } finally { await load(); }
}));

$("manual-form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  guarded(async () => {
    await call("POST", "/api/manual", { name: $("manual-name").value, amount: $("manual-amount").value });
    $("manual-name").value = ""; $("manual-amount").value = "";
    await load();
  });
});

// The display page reads its key from this browser's storage (see display.js), so a signed-in
// device can pair itself without anyone copying a key.
const DISPLAY_KEY = "nw.displayKey";

function deviceName() {
  const ua = navigator.userAgent;
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? "Android phone" : "Android tablet";
  return "This browser";
}

$("open-display").addEventListener("click", (ev) => {
  if (localStorage.getItem(DISPLAY_KEY)) return; // already paired: just follow the link
  ev.preventDefault();
  guarded(async () => {
    const { key } = await call("POST", "/api/keys", { name: deviceName() });
    localStorage.setItem(DISPLAY_KEY, key);
    location.href = "/display";
  });
});

$("display-address").textContent = location.host + "/display";

$("pair-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const result = $("pair-result");
  result.textContent = "";
  try {
    const { name } = await call("POST", "/api/pair/approve", { code: $("pair-code").value, name: $("pair-name").value });
    $("pair-code").value = ""; $("pair-name").value = "";
    result.textContent = `Paired "${name}". The screen switches over in a few seconds.`;
    await load();
  } catch (e) { result.textContent = e.message; }
});

function copyRow(text, label) {
  const button = el("button", { type: "button", class: "secondary", onclick: async () => {
    try { await navigator.clipboard.writeText(text); button.textContent = "Copied"; }
    catch { button.textContent = "Couldn't copy"; }
    setTimeout(() => { button.textContent = label; }, 2000);
  } }, label);
  return el("div", { class: "row" }, button);
}

$("key-form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  guarded(async () => {
    const { key, name } = await call("POST", "/api/keys", { name: $("key-name").value });
    $("key-name").value = "";
    const displayLink = `${location.origin}/display#k=${key}`;
    const appLine = `${location.origin}#k=${key}`;
    const box = $("new-key");
    box.replaceChildren(
      el("p", {}, `Key for "${name}". It is shown only once. Anyone with it can see your totals, so don't share it.`),
      el("p", {}, el("b", {}, "Wall display: "), "open this link on the screen"),
      el("a", { href: displayLink, target: "_blank", rel: "noopener" }, displayLink), copyRow(displayLink, "Copy link"),
      el("p", {}, el("b", {}, "Android app: "), "on the device with the app, ", el("a", { href: `networthwidget://pair?url=${encodeURIComponent(appLine)}` }, "tap to pair"), ", or paste this into the app"), el("div", {}, appLine), copyRow(appLine, "Copy"),
    );
    box.hidden = false;
    await load();
  });
});

$("connect").addEventListener("click", () => guarded(async () => {
  const token = $("token").value.trim();
  if (!token) return;
  $("connect").disabled = true;
  try {
    const r = await call("POST", "/api/connect", { token });
    $("token").value = "";
    status(r.ok ? "" : r.message);
  } finally { $("connect").disabled = false; await load(); }
}));

$("disconnect").addEventListener("click", () => guarded(async () => {
  if (!confirm("Forget the SimpleFIN connection? Accounts and history are kept. Also revoke it in SimpleFIN Bridge.")) return;
  await call("DELETE", "/api/connect"); load();
}));

load();
