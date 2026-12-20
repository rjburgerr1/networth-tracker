"use strict";

const $ = (id) => document.getElementById(id);
const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const fmt = (cents) => money.format(cents / 100);
const signed = (cents) => (cents > 0 ? "+" : "") + fmt(cents);
const cls = (n) => (n < 0 ? "neg" : "pos");

// Optional graded colors: instead of plain red and green, the hue follows the size of the amount,
// from deep red (big losses or debts) through orange, then yellow-green to deep green (big gains).
// Sizes compare on a log scale spanning two powers of ten, so small amounts still show a shade.
const COLORS_KEY = "nw.colors";
function gradeHue(v, max) {
  if (!v || !(max > 0)) return 55; // yellow: nothing either way
  const t = Math.min(1, Math.max(0, 1 + Math.log10(Math.abs(v) / max) / 2));
  return v > 0 ? 70 + 70 * t : 35 - 35 * t;
}
/** Sets the hue on amounts marked with data-v: list items against the largest in their list, others against data-max. */
function applyGrades() {
  for (const list of document.querySelectorAll("ul.list")) {
    const amts = [...list.children].map((li) => li.querySelector(":scope > .amt[data-v]")).filter(Boolean);
    const max = Math.max(0, ...amts.map((e) => Math.abs(Number(e.dataset.v))));
    for (const e of amts) e.style.setProperty("--hue", gradeHue(Number(e.dataset.v), max));
  }
  for (const e of document.querySelectorAll("[data-v][data-max]")) e.style.setProperty("--hue", gradeHue(Number(e.dataset.v), Number(e.dataset.max)));
}
function setColors(mode) {
  document.documentElement.classList.toggle("graded", mode === "graded");
  if ($("color-mode")) $("color-mode").value = mode === "graded" ? "graded" : "simple";
}
setColors(localStorage.getItem(COLORS_KEY));
$("color-mode")?.addEventListener("change", (e) => { localStorage.setItem(COLORS_KEY, e.target.value); setColors(e.target.value); });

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

const units = (cents) => (cents / 100).toLocaleString(); // for accounts that aren't in dollars

const SPARK = { width: 72, height: 24, pad: 3 };

/**
 * A small line of the last 90 days. `sign` is -1 where the amount is shown with its sign flipped.
 * Green means the change helped your net worth and red means it hurt; `good` is -1 where a rising line is bad news.
 */
function sparkline(trend, sign = 1, show = fmt, good = 1) {
  const { width, height, pad } = SPARK;
  const svg = (tag, attrs, ...kids) => {
    const e = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    e.append(...kids);
    return e;
  };
  const points = trend.map(([day, cents]) => [Date.parse(day), sign * cents || 0]); // never -0
  const [start, from] = points[0], [end, to] = points[points.length - 1];
  const values = points.map((p) => p[1]);
  const min = Math.min(...values), max = Math.max(...values);
  // Placed by date, so missed days leave the right gap. A balance that never moved sits in the middle.
  const x = (t) => (end > start ? pad + ((t - start) / (end - start)) * (width - 2 * pad) : width - pad);
  const y = (v) => (max > min ? height - pad - ((v - min) / (max - min)) * (height - 2 * pad) : height / 2);
  const label = points.length < 2
    ? "The trend starts once there is a second day of balances"
    : `Since ${showDay(trend[0][0])}: ${show(from)} to ${show(to)} (${to > from ? "+" : ""}${show(to - from)})`;
  return svg("svg", { class: to === from ? "spark" : "spark " + cls(good * (to - from)), viewBox: `0 0 ${width} ${height}`, width, height, role: "img", "aria-label": label },
    svg("title", {}, label),
    svg("polyline", { points: points.map(([t, v]) => x(t).toFixed(1) + "," + y(v).toFixed(1)).join(" ") }),
    svg("circle", { cx: x(end), cy: y(to), r: 2.5 }));
}

/** Everything the large graph can compare, with signs as in the Accounts tab. Filled in by load(). */
let compareItems = [];
const historyPath = (item) => `/api/history/${encodeURIComponent(item.id)}`;

/** A small graph that opens the item's whole history in the large one (see graph.js). */
function graphButton(item, sign, show, good) {
  const small = sparkline(item.trend, sign, show, good);
  return el("button", {
    type: "button", class: "spark-open", "aria-label": `Open the graph for ${item.name}. ${small.getAttribute("aria-label")}`,
    onclick: () => openGraph({ name: item.name, path: historyPath(item), sign, show, good }),
  }, small);
}

$("total-graph").addEventListener("click", () => openGraph({ name: "Net Worth", path: "/api/history" }));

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
  const hash = location.hash === "#simplefin" ? "#integrations" : location.hash; // its old name
  showTab(tabs.find((t) => "#" + t.id.slice(4) === hash) || tabs[0]);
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
  // Graded colors measure a change against net worth: 1% in a day, or 5% in 30 days, is the strongest.
  const delta = (label, cents, share) => [label + " ", el("span", { class: cents > 0 ? "pos" : cents < 0 ? "neg" : "", "data-v": cents, "data-max": Math.abs(sum.total_cents) * share }, signed(cents))];
  if (sum.change_today_cents != null) parts.push(delta("Today", sum.change_today_cents, 0.01));
  if (sum.change_30d_cents != null) parts.push(delta("30 Days", sum.change_30d_cents, 0.05));
  parts.push([sum.last_sync_ok ? "synced " + new Date(sum.last_sync_ok * 1000).toLocaleString() : "not synced yet"]);
  $("changes").replaceChildren(...parts.flatMap((p, i) => (i ? [" · ", ...p] : p)));
  $("warnings").replaceChildren(...sum.warnings.map((w) => el("li", {}, "⚠ " + w)));

  compareItems = [
    { name: "Net Worth", path: "/api/history", sign: 1 },
    ...s.accounts.filter((a) => !a.foreign).map((a) => ({ name: a.name, path: historyPath(a), sign: a.flipped ? -1 : 1 })),
    ...s.debts.map((d) => ({ name: d.name, path: historyPath(d), sign: -1, debt: true })),
    ...s.manual.map((m) => ({ name: m.name, path: historyPath(m), sign: 1 })),
  ];

  const acc = $("accounts");
  acc.replaceChildren();
  if (!s.accounts.length && !s.debts.length) acc.append(el("li", { class: "muted" }, "No accounts yet. Connect your bank in the Integrations tab."));
  for (const a of s.accounts) {
    const v = a.flipped ? -a.balance_cents : a.balance_cents;
    const notes = [a.org, a.foreign ? a.currency + " (left out)" : "", a.balance_date ? "as of " + new Date(a.balance_date * 1000).toLocaleDateString() : ""].filter(Boolean).join(" · ");
    acc.append(el("li", { class: a.excluded || a.foreign ? "off" : "" },
      el("span", { class: "name" }, a.name, el("small", {}, notes)),
      graphButton(a, a.flipped && !a.foreign ? -1 : 1, a.foreign ? units : fmt),
      el("span", { class: "amt " + cls(v), ...(a.foreign ? {} : { "data-v": v }) }, a.foreign ? units(a.balance_cents) : fmt(v)),
      el("button", { type: "button", onclick: () => guarded(async () => { await call("PATCH", `/api/accounts/${encodeURIComponent(a.id)}`, { excluded: !a.excluded }); load(); }) }, a.excluded ? "Include" : "Exclude"),
    ));
  }
  for (const d of s.debts) {
    acc.append(el("li", {},
      el("span", { class: "name" }, d.name, el("small", {}, "Debt · " + debtSchedule(d))),
      graphButton(d, -1),
      el("span", { class: "amt " + cls(-d.owed_cents), "data-v": -d.owed_cents }, fmt(d.owed_cents ? -d.owed_cents : 0)),
      el("button", { type: "button", onclick: () => { openTab($("tab-debts")); $("tab-debts").focus(); } }, "Manage"),
    ));
  }

  const man = $("manual");
  man.replaceChildren();
  for (const m of s.manual) {
    man.append(el("li", {},
      el("span", { class: "name" }, m.name),
      graphButton(m),
      el("span", { class: "amt " + cls(m.amount_cents), "data-v": m.amount_cents }, fmt(m.amount_cents)),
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

  renderDebts(s);
  applyGrades();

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
  $("keys-empty").hidden = s.keys.length > 0;

  $("sync").disabled = !s.connected && !s.plaid.connected;
  renderSimplefin(s);
  renderPlaid(s.plaid);
  renderScripts(s.manual);

  $("log").replaceChildren(...s.log.map((l) =>
    el("li", {}, el("span", { class: "name" }, (l.ok ? "✓ " : "✗ ") + l.message, el("small", {}, new Date(l.at * 1000).toLocaleString())))));
  document.dispatchEvent(new Event("nw:loaded"));
}

const when = (t) => new Date(t * 1000).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function renderSimplefin(s) {
  $("sf-dot").className = "dot" + (s.connected ? " on" : "");
  $("conn-state").textContent = !s.connected ? "Not connected"
    : (s.summary.last_sync_ok ? "Synced " + when(s.summary.last_sync_ok) : "Connected") + (s.connected_via_secret ? " · from a secret" : "");
  $("sf-open").hidden = s.connected;
  $("disconnect").hidden = !s.connected || s.connected_via_secret;
  if (s.connected) showSimplefinForm(false);
}

function showSimplefinForm(open) {
  $("sf-form").hidden = !open;
  $("sf-open").setAttribute("aria-expanded", String(open));
  $("sf-open").textContent = open ? "Cancel" : "Connect";
  $("sf-open").className = open ? "secondary" : "";
}

function renderPlaid(p) {
  const sandbox = p.env === "sandbox" ? " · Sandbox" : "";
  $("plaid-dot").className = "dot" + (p.error ? " err" : p.connected ? " on" : "");
  $("plaid-state").textContent = p.error
    || (!p.configured ? "Add PLAID_CLIENT_ID and PLAID_SECRET to set up"
    : p.connected ? `${p.institution}${p.last_sync ? " · synced " + when(p.last_sync) : ""}${sandbox}`
    : "Not connected" + (sandbox && sandbox + ": test login user_good / pass_good"));
  $("plaid-connect").hidden = !p.configured || !!p.error || p.connected;
  $("plaid-sync").hidden = $("plaid-disconnect").hidden = !p.connected;
}

// The local scripts save manual entries with these names.
const SCRIPTS = [
  { entry: "Nelnet student loans", name: "Nelnet", file: "nelnet_login.py" },
  { entry: "IRS balance", name: "IRS", file: "irs_balance.py" },
];

function renderScripts(manual) {
  $("scripts").replaceChildren(...SCRIPTS.map((sc) => {
    const m = manual.find((e) => e.name.toLowerCase() === sc.entry.toLowerCase());
    return el("li", {},
      el("span", { class: "dot" + (m ? " on" : "") }),
      el("span", { class: "name" }, sc.name, el("small", {}, el("code", {}, "scripts/" + sc.file), m ? "" : " · not run yet")),
      m ? el("span", { class: "amt " + cls(m.amount_cents) }, fmt(m.amount_cents)) : null,
    );
  }));
}

const FREQUENCY = { weekly: "every week", biweekly: "every 2 weeks", monthly: "every month" };
const FREQUENCY_LABEL = { weekly: "Every Week", biweekly: "Every 2 Weeks", monthly: "Every Month" };
const EVENT = { start: "Starting Balance", scheduled: "Automatic Payment", payment: "Extra Payment", charge: "Charge Added", set: "Balance Corrected" };
// Days are plain YYYY-MM-DD; noon keeps them from shifting in any time zone.
const showDay = (day) => new Date(day + "T12:00:00").toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });

const field = (label, input) => el("label", { class: "field small" }, label, input);
const select = (options) => el("select", {}, ...options.map(([value, text]) => el("option", { value }, text)));

/** The form for a new debt, or for the name and schedule of an existing one. */
function debtForm(today, debt, save) {
  const name = el("input", { required: "", maxlength: "60", placeholder: "e.g. IRS balance" });
  const balance = debt ? null : el("input", { required: "", inputmode: "decimal", placeholder: "e.g. 5400" });
  const payment = el("input", { inputmode: "decimal", placeholder: "Empty if none" });
  const frequency = select(Object.entries(FREQUENCY_LABEL));
  const next = el("input", { type: "date", min: today });
  const rate = el("input", { inputmode: "decimal", placeholder: "Optional, e.g. 6.5" });
  frequency.value = debt?.frequency || "monthly";
  if (debt) {
    name.value = debt.name;
    payment.value = debt.payment_cents ? (debt.payment_cents / 100).toFixed(2) : "";
    next.value = debt.next_day || "";
    rate.value = debt.rate ?? "";
  }
  const needDate = () => { next.required = payment.value.trim() !== ""; };
  payment.addEventListener("input", needDate);
  needDate();
  return el("form", { class: "row", onsubmit: (ev) => {
    ev.preventDefault();
    guarded(async () => {
      await save({ name: name.value, balance: balance?.value, payment: payment.value, frequency: frequency.value, next_day: next.value, rate: rate.value });
      await load();
    });
  } },
    field("Name", name), balance && field("What You Owe Now", balance), field("Automatic Payment", payment),
    field("How Often", frequency), field("Next Payment", next),
    field("Yearly Interest % (For Projections)", rate),
    el("button", { type: "submit" }, debt ? "Save" : "Add Debt"));
}

/** The form for a change outside the payment schedule. */
function changeForm(debt) {
  const kind = select([["payment", "Extra Payment"], ["charge", "Added Charge, Interest or Penalty"], ["set", "Set the Exact Balance"]]);
  const amount = el("input", { required: "", inputmode: "decimal", placeholder: "e.g. 500" });
  const note = el("input", { maxlength: "120", placeholder: "Optional" });
  return el("form", { class: "row", onsubmit: (ev) => {
    ev.preventDefault();
    guarded(async () => {
      await call("POST", `/api/debts/${debt.id}/events`, { kind: kind.value, amount: amount.value, note: note.value });
      await load();
    });
  } },
    field("What Changed", kind), field("Amount", amount), field("Note", note), el("button", { type: "submit" }, "Save"));
}

function debtSchedule(d) {
  const interest = d.rate ? ` · ${d.rate}% interest` : "";
  if (!d.payment_cents) return "No automatic payment" + interest;
  return `${fmt(d.payment_cents)} ${FREQUENCY[d.frequency]}` + (d.owed_cents ? ` · next ${showDay(d.next_day)}` : " · paid off") + interest;
}

function renderDebts(s) {
  const open = new Set([...document.querySelectorAll("#debts details[open]")].map((d) => d.dataset.debt));
  $("debts").replaceChildren(...s.debts.map((d) => {
    const change = el("div", { class: "wide", hidden: "" }, changeForm(d));
    const edit = el("div", { class: "wide", hidden: "" }, debtForm(s.today, d, (body) => call("PATCH", `/api/debts/${d.id}`, body)));
    const toggle = (show, hide) => () => { show.hidden = !show.hidden; hide.hidden = true; };
    const history = el("details", { class: "wide small", "data-debt": d.id }, el("summary", {}, "History", el("span", { class: "count" }, `(${d.events.length})`)),
      el("ul", { class: "list" }, ...d.events.map((e) => el("li", {},
        el("span", { class: "name" }, EVENT[e.kind] || e.kind, el("small", {}, showDay(e.day) + (e.note ? " · " + e.note : ""))),
        // Owing more is bad news, so the color is the opposite of the sign.
        el("span", { class: "amt " + cls(-e.change_cents), "data-v": -e.change_cents }, e.kind === "start" ? fmt(e.change_cents) : signed(e.change_cents)),
        e.can_undo ? el("button", { type: "button", onclick: () => guarded(async () => {
          if (!confirm(`Undo "${EVENT[e.kind]}" of ${signed(e.change_cents)}?`)) return;
          await call("DELETE", `/api/debts/${d.id}/events/${e.id}`); await load();
        }) }, "Undo") : null))));
    history.open = open.has(d.id);
    return el("li", {},
      el("span", { class: "name" }, d.name, el("small", {}, debtSchedule(d))),
      graphButton(d, 1, fmt, -1), // owing more is bad news
      el("span", { class: "amt " + cls(-d.owed_cents), "data-v": -d.owed_cents }, fmt(d.owed_cents)),
      el("button", { type: "button", onclick: toggle(change, edit) }, "Record Change"),
      el("button", { type: "button", onclick: toggle(edit, change) }, "Edit"),
      el("button", { type: "button", onclick: () => guarded(async () => {
        if (!confirm(`Remove "${d.name}" and its history?`)) return;
        await call("DELETE", `/api/debts/${d.id}`); await load();
      }) }, "Remove"),
      change, edit, history);
  }));
  $("debt-add-form").replaceChildren(debtForm(s.today, null, async (body) => {
    await call("POST", "/api/debts", body);
    $("debt-add").open = false;
  }));
  if (!s.debts.length) $("debt-add").open = true;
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
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? "Android Phone" : "Android Tablet";
  return "This Browser";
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
    catch { button.textContent = "Couldn't Copy"; }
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
      el("p", {}, `"${name}" · shown once, keep it private`),
      el("p", {}, el("b", {}, "Wall Display")),
      el("a", { href: displayLink, target: "_blank", rel: "noopener" }, displayLink), copyRow(displayLink, "Copy Link"),
      el("p", {}, el("b", {}, "Android App"), " · ", el("a", { href: `networthwidget://pair?url=${encodeURIComponent(appLine)}` }, "tap to pair")), el("div", {}, appLine), copyRow(appLine, "Copy"),
    );
    box.hidden = false;
    await load();
  });
});

$("sf-open").addEventListener("click", () => {
  showSimplefinForm($("sf-form").hidden);
  if (!$("sf-form").hidden) $("token").focus();
});

$("sf-form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  guarded(async () => {
    const token = $("token").value.trim();
    if (!token) return;
    $("connect").disabled = true;
    try {
      const r = await call("POST", "/api/connect", { token });
      $("token").value = "";
      status(r.ok ? "" : r.message);
    } finally { $("connect").disabled = false; await load(); }
  });
});

$("plaid-sync").addEventListener("click", () => guarded(async () => {
  $("plaid-sync").disabled = true;
  try { const r = await call("POST", "/api/plaid/sync"); status(r.ok ? "" : r.message); } finally { $("plaid-sync").disabled = false; await load(); }
}));

$("plaid-disconnect").addEventListener("click", () => guarded(async () => {
  if (!confirm("Disconnect Plaid? Its accounts and their history are removed from your net worth.")) return;
  await call("DELETE", "/api/plaid"); load();
}));

$("disconnect").addEventListener("click", () => guarded(async () => {
  if (!confirm("Disconnect SimpleFIN? Accounts and history are kept. Also revoke it in SimpleFIN Bridge.")) return;
  await call("DELETE", "/api/connect"); load();
}));

load();
