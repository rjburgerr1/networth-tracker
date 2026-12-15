import {
  h, money, longDate, timeAgo, localToday, localDate, toast, openDialog, confirmDialog,
  TYPE_LABELS, LIABILITY_TYPES, typeLabel,
} from "./ui.js";
import { lineChart, breakdownBars, historyTable } from "./chart.js";
import { changeBars, sparkline, effectBetween, trendValue, signedMoney, periods, firstDefined } from "./trends.js";

const view = document.getElementById("view");
const topbar = document.querySelector(".topbar");

// ---------- API ----------

class AuthRequired extends Error {}

async function api(path, { method = "GET", body, query } = {}) {
  const url = new URL(`/api${path}`, location.origin);
  for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) url.searchParams.set(k, v);
  const res = await fetch(url, {
    method,
    credentials: "same-origin",
    headers: body !== undefined ? { "Content-Type": "application/json" } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401 && !path.startsWith("/auth/login")) {
    showLogin();
    throw new AuthRequired();
  }
  if (!res.ok) {
    let detail = `Request failed (HTTP ${res.status})`;
    try {
      const data = await res.json();
      if (typeof data.detail === "string") detail = data.detail;
      else if (Array.isArray(data.detail)) detail = data.detail.map((d) => d.msg).join("; ");
    } catch { /* not JSON */ }
    throw new Error(detail);
  }
  return res.status === 204 ? null : res.json();
}

function reportError(err, target) {
  if (err instanceof AuthRequired) return;
  console.error(err);
  if (target) target.textContent = err.message;
  else toast(err.message);
}

// ---------- Routing ----------

const routes = { overview: renderOverview, history: renderHistory, accounts: renderAccounts, connections: renderConnections, settings: renderSettings };

function currentRoute() {
  const name = location.hash.replace(/^#\/?/, "").split("?")[0] || "overview";
  return routes[name] ? name : "overview";
}

async function route() {
  const name = currentRoute();
  for (const a of document.querySelectorAll("nav a")) {
    if (a.dataset.route === name) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  window.scrollTo(0, 0);
  for (const d of document.querySelectorAll("dialog")) { d.close(); d.remove(); }
  try {
    await routes[name]();
  } catch (err) {
    reportError(err);
  }
}

// ---------- Login ----------

async function showLogin() {
  topbar.hidden = true;
  let me = { password_set: true, totp_enabled: true };
  try { me = await api("/auth/me"); } catch { /* show the form anyway */ }
  const error = h("p", { class: "form-error", role: "alert" });
  if (!me.password_set) return showSetup();
  const password = h("input", { type: "password", name: "password", autocomplete: "current-password", required: true });
  const code = h("input", { type: "text", name: "code", inputmode: "numeric", autocomplete: "one-time-code",
    pattern: "[0-9]{6}", maxlength: 6, required: me.totp_enabled });
  const submit = h("button", { type: "submit", class: "primary" }, "Sign in");
  const form = h("form", { class: "stack" },
    h("label", { class: "field" }, "Password", password),
    me.totp_enabled && h("label", { class: "field" }, "Authenticator code", code),
    error, submit);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    submit.disabled = true;
    error.textContent = "";
    try {
      await api("/auth/login", { method: "POST", body: { password: password.value, code: code.value || null } });
      password.value = "";
      start();
    } catch (err) {
      reportError(err, error);
      code.value = "";
    } finally {
      submit.disabled = false;
    }
  });
  view.replaceChildren(h("div", { class: "login card stack" },
    h("div", {}, h("h1", {}, "Net Worth"), h("p", { class: "muted" }, "Sign in to continue.")), form));
  password.focus();
}

async function showSetup() {
  topbar.hidden = true;
  const code = h("input", { type: "text", autocomplete: "off", spellcheck: "false", required: true,
    placeholder: "XXXX-XXXX-XXXX", class: "mono" });
  const password = h("input", { type: "password", autocomplete: "new-password", minlength: 12, required: true });
  const repeat = h("input", { type: "password", autocomplete: "new-password", required: true });
  const error = h("p", { class: "form-error", role: "alert" });
  const submit = h("button", { type: "submit", class: "primary" }, "Set password");
  const form = h("form", { class: "stack" },
    h("label", { class: "field" }, "Setup code (shown in the server's console when it starts)", code),
    h("label", { class: "field" }, "Choose a password (at least 12 characters)", password),
    h("label", { class: "field" }, "Repeat password", repeat),
    error, submit);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    error.textContent = "";
    if (password.value !== repeat.value) { error.textContent = "The passwords don't match."; return; }
    submit.disabled = true;
    try {
      await api("/auth/setup", { method: "POST", body: { setup_code: code.value, password: password.value } });
      password.value = repeat.value = "";
      toast("You're set up. Next: turn on authenticator codes.");
      location.hash = "#/settings";
      start();
    } catch (err) {
      reportError(err, error);
    } finally {
      submit.disabled = false;
    }
  });
  view.replaceChildren(h("div", { class: "login card stack" },
    h("div", {}, h("h1", {}, "Welcome"),
      h("p", { class: "muted" }, "This is a new install. Set the password that protects it. The setup code proves you're the person running the server.")),
    form,
    h("p", { class: "muted small" }, "Lost the code? Restart the server for a new one, or set the password from the server with ",
      h("code", {}, "uv run python -m app.cli set-password"), ".")));
  code.focus();
}

// ---------- Overview ----------

// History days follow the browser's calendar, not the server's UTC clock.
const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

let historyRange = localStorage.getItem("historyRange") || "90";
let showHistoryTable = false;

function deltaText(current, past, currency) {
  if (past === undefined) return null;
  const d = current - past;
  if (Math.abs(d) < 0.005) return h("span", { class: "delta" }, "No change");
  const pct = past !== 0 ? ` (${d > 0 ? "+" : ""}${((d / Math.abs(past)) * 100).toFixed(1)}%)` : "";
  return h("span", { class: `delta ${d > 0 ? "up" : "down"}` },
    `${d > 0 ? "▲ +" : "▼ −"}${money(Math.abs(d), currency)}${pct}`);
}

async function renderOverview() {
  view.classList.add("loading");
  const tz = browserZone();
  const historyQuery = historyRange === "all" ? { all: true, tz } : { days: historyRange, tz };
  const [nw, history, connections] = await Promise.all([
    api("/networth"), api("/networth/history", { query: historyQuery }), api("/connections"),
  ]);
  view.classList.remove("loading");
  const cur = nw.currency;
  const points = history.points;
  const first = points.find((p) => p.assets || p.liabilities) ?? points[0];

  const banners = [];
  const broken = connections.filter((c) => c.status !== "active" || (c.errors && c.errors.length));
  for (const c of broken) {
    const crit = c.status !== "active";
    banners.push(h("div", { class: `banner ${crit ? "crit" : "warn"}` },
      h("span", { class: "icon", "aria-hidden": "true" }, "!"),
      h("div", {}, h("strong", {}, crit ? `${c.name} needs attention. ` : `${c.name} reported problems. `),
        (c.errors ?? []).map((e) => e.message).join(" ") || "",
        " ", h("a", { href: "#/connections" }, "View connections"))));
  }
  if (nw.stale_account_ids.length) {
    banners.push(h("div", { class: "banner warn" }, h("span", { class: "icon", "aria-hidden": "true" }, "!"),
      h("div", {}, `${nw.stale_account_ids.length} account(s) haven't updated in a few days, so the total may be out of date. `,
        h("a", { href: "#/accounts" }, "See accounts"))));
  }
  if (nw.unconverted.length) {
    banners.push(h("div", { class: "banner warn" }, h("span", { class: "icon", "aria-hidden": "true" }, "i"),
      h("div", {}, `Not included: ${nw.unconverted.map((u) => u.name).join(", ")} (other currencies; conversion comes later).`)));
  }

  const isEmpty = !nw.accounts.length && !connections.length;
  if (isEmpty) {
    view.replaceChildren(h("div", { class: "stack" }, h("div", { class: "card stack" },
      h("h2", {}, "Welcome"),
      h("p", {}, "Nothing to show yet. Connect your banks through SimpleFIN, or add an account by hand."),
      h("div", { class: "row" },
        h("a", { class: "button primary", href: "#/connections" }, "Connect SimpleFIN"),
        h("a", { class: "button", href: "#/accounts" }, "Add an account")))));
    return;
  }

  const rangeButtons = h("div", { class: "segmented", role: "group", "aria-label": "Time range" },
    ...[["30", "30D"], ["90", "90D"], ["365", "1Y"], ["all", "All"]].map(([value, label]) =>
      h("button", { type: "button", "aria-pressed": String(historyRange === value),
        onclick: () => { historyRange = value; localStorage.setItem("historyRange", value); renderOverview(); } }, label)));
  const tableToggle = h("button", { type: "button", class: "ghost small",
    onclick: () => { showHistoryTable = !showHistoryTable; renderOverview(); } },
    showHistoryTable ? "Show chart" : "Show table");

  const chartBox = h("div");
  const barsBox = h("div");
  const rangeLabel = { 30: "30 days", 90: "90 days", 365: "year", all: "all time" }[historyRange];

  view.replaceChildren(h("div", { class: "stack" },
    ...banners,
    h("section", { class: "card", "aria-label": "Net worth" },
      h("div", { class: "hero-label" }, "Net worth"),
      h("div", { class: "hero-value" }, money(nw.net_worth, cur)),
      h("div", { class: "row" },
        deltaText(nw.net_worth, first?.net_worth, cur),
        first && h("span", { class: "muted small" }, `over ${rangeLabel}`),
        nw.last_synced_at && h("span", { class: "muted small" }, `· Synced ${timeAgo(nw.last_synced_at)}`)),
      h("div", { class: "tiles" },
        h("div", { class: "tile" }, h("div", { class: "label" }, h("span", { class: "key asset" }), "Assets"),
          h("div", { class: "value" }, money(nw.assets, cur))),
        h("div", { class: "tile" }, h("div", { class: "label" }, h("span", { class: "key liability" }), "Liabilities"),
          h("div", { class: "value" }, money(nw.liabilities, cur))))),
    h("section", { class: "card" },
      h("header", {}, h("h2", {}, "History"), h("div", { class: "row" }, tableToggle, rangeButtons)),
      chartBox),
    h("section", { class: "card" }, h("header", {}, h("h2", {}, "Breakdown")), barsBox),
  ));

  if (showHistoryTable) chartBox.append(historyTable(points, cur));
  else lineChart(chartBox, points, cur);
  breakdownBars(barsBox, nw.by_type, typeLabel, cur);
}

// ---------- History ----------

let trendRange = localStorage.getItem("trendRange") || "90";
let showTrendTable = false;

async function renderHistory() {
  const query = trendRange === "all" ? { all: true, tz: browserZone() } : { days: trendRange, tz: browserZone() };
  const [hist, acc] = await Promise.all([api("/networth/history", { query }), api("/networth/history/accounts", { query })]);
  const cur = acc.currency;

  // Start where tracking starts, so days before your first balance aren't shown as zero.
  const firstDay = Math.min(...acc.accounts.map((a) => firstDefined(a.values)).filter((i) => i >= 0), Infinity);
  const begin = Number.isFinite(firstDay) ? firstDay : acc.dates.length;
  const dates = acc.dates.slice(begin);
  const accounts = acc.accounts.map((a) => ({ ...a, values: a.values.slice(begin) }));
  const points = hist.points.slice(begin);
  const last = dates.length - 1;

  const rangeButtons = h("div", { class: "segmented", role: "group", "aria-label": "Time range" },
    ...[["30", "30D"], ["90", "90D"], ["182", "6M"], ["365", "1Y"], ["all", "All"]].map(([value, label]) =>
      h("button", { type: "button", "aria-pressed": String(trendRange === value),
        onclick: () => { trendRange = value; localStorage.setItem("trendRange", value); renderHistory(); } }, label)));

  if (last < 1) {
    view.replaceChildren(h("div", { class: "stack" },
      h("div", { class: "row spread" }, h("h1", {}, "History"), rangeButtons),
      h("div", { class: "card empty" }, "History builds up as balances sync each day. Check back tomorrow.")));
    return;
  }

  const rows = accounts.map((a) => ({ a, effect: effectBetween(a, 0, last), now: a.values[last],
    added: a.values[0] === null || a.values[0] === undefined }));
  const sum = (list) => list.reduce((t, r) => t + r.effect, 0);
  const total = sum(rows), assetsEffect = sum(rows.filter((r) => r.a.kind === "asset"));
  const debtEffect = sum(rows.filter((r) => r.a.kind === "liability"));
  const added = rows.filter((r) => r.added);
  const rangeText = `${longDate(dates[0])} – ${longDate(dates[last])}`;

  const tile = (label, effect, note) => h("div", { class: "tile" },
    h("div", { class: "label" }, label), h("div", { class: "value" }, trendValue(effect, null, cur)),
    note ? h("div", { class: "small muted" }, note) : null);

  const barsBox = h("div"), lineBox = h("div");
  const tableToggle = h("button", { type: "button", class: "ghost small",
    onclick: () => { showTrendTable = !showTrendTable; renderHistory(); } }, showTrendTable ? "Show chart" : "Show table");

  const byEffect = [...rows].sort((x, y) => Math.abs(y.effect) - Math.abs(x.effect));
  view.replaceChildren(h("div", { class: "stack" },
    h("div", { class: "row spread" }, h("h1", {}, "History"), rangeButtons),
    h("section", { class: "card" },
      h("div", { class: "hero-label" }, `Change in net worth · ${rangeText}`),
      h("div", { class: "hero-value" }, trendValue(total, signedMoney(total, cur).replace(/^[▲▼] /, ""), cur)),
      h("div", { class: "row small muted" },
        `${money(points[0]?.net_worth, cur)} → ${money(points[last]?.net_worth, cur)}`),
      h("div", { class: "tiles" },
        tile("Assets", assetsEffect, assetsEffect > 0 ? "grew" : assetsEffect < 0 ? "shrank" : null),
        tile("Debts", debtEffect, debtEffect > 0 ? "paid down" : debtEffect < 0 ? "went up" : null)),
      added.length ? h("p", { class: "small muted" }, `Not counted as gains or losses: ${added.map((r) => r.a.name).join(", ")} `
        + "(added during this period; counted from its first balance).") : null),
    h("section", { class: "card" },
      h("header", {}, h("h2", {}, dates.length <= 100 ? "Gains and losses by week" : "Gains and losses by month"),
        h("div", { class: "row" }, tableToggle)),
      barsBox,
      h("p", { class: "small muted legend" },
        h("span", { class: "legend-item" }, h("span", { class: "legend-key gain" }), "▲ Raised net worth"),
        h("span", { class: "legend-item" }, h("span", { class: "legend-key loss" }), "▼ Lowered it"),
        h("span", {}, "Paying down a debt counts as a gain."))),
    h("section", { class: "card" }, h("header", {}, h("h2", {}, "Net worth")), lineBox),
    h("section", { class: "card" },
      h("header", {}, h("h2", {}, "By account")),
      h("div", { class: "table-scroll" }, h("table", {},
        h("thead", {}, h("tr", {}, h("th", {}, "Account"), h("th", {}, "Trend"),
          h("th", { class: "num" }, "Balance now"), h("th", { class: "num" }, "Effect on net worth"))),
        h("tbody", {}, ...byEffect.map((r) => h("tr", {},
          h("td", {}, r.a.name, h("div", { class: "small muted" },
            [r.a.institution, r.a.kind === "liability" ? "owed" : null].filter(Boolean).join(" · "))),
          h("td", {}, sparkline(r.a, r.effect)),
          h("td", { class: "num" }, money(r.now, cur)),
          h("td", { class: "num" }, trendValue(r.effect, null, cur))))))))));

  if (showTrendTable) {
    const ps = periods(dates);
    barsBox.append(h("table", {},
      h("thead", {}, h("tr", {}, h("th", {}, "Period"), h("th", { class: "num" }, "Change"))),
      h("tbody", {}, ...[...ps].reverse().map((p) => {
        const v = accounts.reduce((t, a) => t + effectBetween(a, p.start, p.end), 0);
        return h("tr", {}, h("td", {}, p.label), h("td", { class: "num" }, trendValue(v, null, cur)));
      }))));
  } else {
    changeBars(barsBox, accounts, dates, cur);
  }
  lineChart(lineBox, points, cur);
}

// ---------- Accounts ----------

let showArchived = false;

async function renderAccounts() {
  const accounts = await api("/accounts", { query: { include_archived: showArchived } });
  const groups = [
    ["Assets", accounts.filter((a) => a.kind === "asset")],
    ["Liabilities", accounts.filter((a) => a.kind === "liability")],
  ];
  const tables = groups.filter(([, rows]) => rows.length).map(([title, rows]) => {
    const totals = {};
    for (const a of rows) if (!a.is_archived && a.balance !== null) totals[a.currency] = (totals[a.currency] ?? 0) + a.balance;
    return h("section", { class: "card" },
      h("header", {}, h("h2", {}, title)),
      h("table", {},
        h("thead", {}, h("tr", {}, h("th", {}, "Account"), h("th", {}, "Type"), h("th", {}, "Updated"),
          h("th", { class: "num" }, title === "Liabilities" ? "Owed" : "Balance"))),
        h("tbody", {},
          ...rows.map((a) => h("tr", { class: "clickable", tabindex: 0,
            onclick: () => editAccount(a), onkeydown: (e) => e.key === "Enter" && editAccount(a) },
            h("td", {}, h("div", {}, a.name), h("div", { class: "muted small" }, a.institution ?? (a.is_manual ? "Manual" : ""))),
            h("td", {}, typeLabel(a.type)),
            h("td", {},
              a.is_archived ? h("span", { class: "badge" }, "Archived")
                : a.is_stale ? h("span", { class: "badge warn" }, "! Stale")
                : h("span", { class: "muted small" }, a.balance_as_of ? timeAgo(a.balance_as_of) : "No balance")),
            h("td", { class: "num" }, a.balance === null ? "—" : money(a.balance, a.currency.length === 3 ? a.currency : "USD")))),
          ...Object.entries(totals).map(([c, t]) => h("tr", { class: "group-total" },
            h("td", { colspan: 3 }, "Total"), h("td", { class: "num" }, money(t, c)))))));
  });

  view.replaceChildren(h("div", { class: "stack" },
    h("div", { class: "row spread" },
      h("h1", {}, "Accounts"),
      h("div", { class: "row" },
        h("label", { class: "check" }, h("input", { type: "checkbox", checked: showArchived,
          onchange: (e) => { showArchived = e.target.checked; renderAccounts(); } }), "Show archived"),
        h("button", { type: "button", onclick: importStudentAid }, "Import student loans"),
        h("button", { type: "button", class: "primary", onclick: addAccount }, "Add account"))),
    tables.length ? tables : h("div", { class: "card empty" }, "No accounts yet."),
    h("p", { class: "muted small" }, "Liabilities show the amount owed as a positive number. Select an account to edit it or record a balance.")));
}

function typeSelect(value) {
  return h("select", { name: "type" },
    ...Object.entries(TYPE_LABELS).map(([v, label]) => h("option", { value: v, selected: v === value }, label)));
}

function kindSelect(value) {
  return h("select", { name: "kind" },
    h("option", { value: "asset", selected: value === "asset" }, "Asset (something you own)"),
    h("option", { value: "liability", selected: value === "liability" }, "Liability (something you owe)"));
}

function importStudentAid() {
  const ACTION = { create: ["ok", "New"], update: ["warn", "Update"], unchanged: ["", "No change"], skip: ["", "Paid off"] };
  openDialog("Import federal student loans", (close) => {
    const body = h("div", { class: "stack" });
    const file = h("input", { type: "file", accept: ".txt,text/plain", required: true });
    const modeTotal = h("input", { type: "radio", name: "aidmode", value: "total", checked: true });
    const modeEach = h("input", { type: "radio", name: "aidmode", value: "per_loan" });
    const error = h("p", { class: "form-error", role: "alert" });
    let text = "";
    const mode = () => (modeEach.checked ? "per_loan" : "total");

    async function send(apply) {
      return api("/import/studentaid", { method: "POST", body: { text, mode: mode(), apply } });
    }

    function showPick() {
      const form = h("form", { class: "stack" },
        h("ol", { class: "small" },
          h("li", {}, "Sign in at ", h("a", { href: "https://studentaid.gov/aid-summary/", target: "_blank", rel: "noopener noreferrer" }, "studentaid.gov"),
            " and open your aid summary."),
          h("li", {}, "Choose “Download My Aid Data” and save the file (MyStudentData.txt)."),
          h("li", {}, "Choose it here. You'll see what changes before anything is saved.")),
        h("label", { class: "field" }, "My Aid Data file", file),
        h("fieldset", { class: "stack" },
          h("legend", { class: "small" }, "Show loans as"),
          h("label", { class: "check" }, modeTotal, "One account with the total"),
          h("label", { class: "check" }, modeEach, "One account per loan")),
        h("p", { class: "small muted" }, "The file also contains your name, address and part of your SSN. "
          + "Only loan balances, types and servicers are kept; the file itself isn't saved."),
        error,
        h("div", { class: "dialog-actions" },
          h("button", { type: "button", onclick: () => close() }, "Cancel"),
          h("button", { type: "submit", class: "primary" }, "Preview")));
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        error.textContent = "";
        const f = file.files[0];
        if (!f) return;
        if (f.size > 5_000_000) { error.textContent = "That file is too large to be a My Aid Data file."; return; }
        try {
          text = await f.text();
          showPreview(await send(false));
        } catch (err) { reportError(err, error); }
      });
      body.replaceChildren(form);
    }

    function showPreview(r) {
      const changes = r.items.filter((i) => i.action === "create" || i.action === "update").length;
      const err = h("p", { class: "form-error", role: "alert" });
      const importBtn = h("button", { type: "button", class: "primary", disabled: !changes && !r.archived.length, onclick: async () => {
        importBtn.disabled = true;
        try {
          const done = await send(true);
          const n = done.items.filter((i) => i.action === "create" || i.action === "update").length;
          toast(n ? `Student loans imported: ${n} account(s) updated` : "Student loans already up to date");
          close();
          renderAccounts();
        } catch (e) { reportError(e, err); importBtn.disabled = false; }
      } }, "Import");
      body.replaceChildren(
        h("p", {}, `Total owed: `, h("strong", {}, money(r.total)), r.as_of ? ` as of ${longDate(r.as_of)}` : "",
          ` · ${r.loans_in_file} loan(s) in the file`),
        h("div", { class: "table-wrap" }, h("table", {},
          h("thead", {}, h("tr", {}, h("th", {}, "Account"), h("th", {}, "Status"), h("th", { class: "num" }, "Owed"), h("th", {}))),
          h("tbody", {}, ...r.items.map((i) => {
            const [cls, label] = ACTION[i.action];
            return h("tr", {},
              h("td", {}, i.name, i.servicer ? h("div", { class: "small muted" }, i.servicer) : null),
              h("td", { class: "small" }, i.status),
              h("td", { class: "num" }, money(i.balance)),
              h("td", {}, h("span", { class: `badge ${cls}` }, label)));
          })))),
        ...(r.archived.length ? [h("p", { class: "small" }, "So loans aren't counted twice, these will be archived: ", r.archived.join(", "), ".")] : []),
        h("p", { class: "small muted" }, "Balances are principal plus interest, dated when StudentAid.gov last updated them. "
          + "Loans paid off before you started tracking are left out."),
        err,
        h("div", { class: "dialog-actions" },
          h("button", { type: "button", onclick: showPick }, "Back"),
          importBtn));
    }

    showPick();
    return body;
  });
}

function addAccount() {
  openDialog("Add account", (close) => {
    const name = h("input", { required: true, maxlength: 120, placeholder: "e.g. House, Car, 401k" });
    const type = typeSelect("other");
    const kind = kindSelect("asset");
    type.addEventListener("change", () => { kind.value = LIABILITY_TYPES.has(type.value) ? "liability" : "asset"; });
    const institution = h("input", { maxlength: 120 });
    const balance = h("input", { type: "number", step: "0.01", inputmode: "decimal", required: true });
    const error = h("p", { class: "form-error", role: "alert" });
    const form = h("form", { class: "stack" },
      h("label", { class: "field" }, "Name", name),
      h("div", { class: "grid-2" }, h("label", { class: "field" }, "Type", type), h("label", { class: "field" }, "Counts as", kind)),
      h("label", { class: "field" }, "Institution (optional)", institution),
      h("label", { class: "field" }, "Current balance (for liabilities, the amount owed)", balance),
      error,
      h("div", { class: "dialog-actions" },
        h("button", { type: "button", onclick: () => close() }, "Cancel"),
        h("button", { type: "submit", class: "primary" }, "Add")));
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        await api("/accounts", { method: "POST", body: {
          name: name.value, type: type.value, kind: kind.value,
          institution: institution.value || null, initial_balance: balance.value,
        } });
        close();
        toast("Account added");
        renderAccounts();
      } catch (err) { reportError(err, error); }
    });
    queueMicrotask(() => name.focus());
    return form;
  });
}

function editAccount(a) {
  openDialog(a.name, (close) => {
    const name = h("input", { required: true, maxlength: 120, value: a.name });
    const type = typeSelect(a.type);
    const kind = kindSelect(a.kind);
    type.addEventListener("change", () => { kind.value = LIABILITY_TYPES.has(type.value) ? "liability" : "asset"; });
    const archived = h("input", { type: "checkbox", checked: a.is_archived });
    const error = h("p", { class: "form-error", role: "alert" });

    const balance = h("input", { type: "number", step: "0.01", inputmode: "decimal" });
    const asOf = h("input", { type: "date", value: localToday(), max: localToday() });

    const save = async (e) => {
      e.preventDefault();
      try {
        await api(`/accounts/${a.id}`, { method: "PATCH", body: {
          name: name.value, type: type.value, kind: kind.value, is_archived: archived.checked } });
        if (balance.value !== "") {
          // Today = "now"; an earlier date = noon local time on that day (back-filling history).
          const asOfIso = asOf.value === localToday() ? null : new Date(`${asOf.value}T12:00:00`).toISOString();
          await api(`/accounts/${a.id}/balances`, { method: "POST", body: { balance: balance.value, as_of: asOfIso } });
        }
        close();
        toast("Saved");
        renderAccounts();
      } catch (err) { reportError(err, error); }
    };
    const remove = async () => {
      const ok = await confirmDialog("Delete account permanently?",
        `This deletes "${a.name}" and all of its balance history. It can't be undone. To just hide it, use Archive instead.`,
        "Delete permanently", true);
      if (!ok) return;
      try {
        await api(`/accounts/${a.id}`, { method: "DELETE" });
        close();
        toast("Account deleted");
        renderAccounts();
      } catch (err) { reportError(err, error); }
    };
    const form = h("form", { class: "stack" },
      h("p", { class: "muted small" },
        a.is_manual ? "Manual account." : `Synced from ${a.institution ?? "a connection"}. Your edits here are kept on future syncs.`,
        a.balance !== null ? ` Current: ${money(a.balance, a.currency.length === 3 ? a.currency : "USD")}${a.balance_as_of ? ` as of ${localDate(a.balance_as_of)}` : ""}.` : ""),
      h("label", { class: "field" }, "Name", name),
      h("div", { class: "grid-2" }, h("label", { class: "field" }, "Type", type), h("label", { class: "field" }, "Counts as", kind)),
      h("h3", {}, "Record a balance"),
      h("div", { class: "grid-2" },
        h("label", { class: "field" }, a.kind === "liability" ? "Amount owed" : "Balance", balance),
        h("label", { class: "field" }, "As of", asOf)),
      h("label", { class: "check" }, archived, "Archived (hidden and left out of net worth; history kept)"),
      error,
      h("div", { class: "dialog-actions" },
        h("button", { type: "button", class: "ghost danger", onclick: remove }, "Delete…"),
        h("span", { style: { flex: "1" } }),
        h("button", { type: "button", onclick: () => close() }, "Cancel"),
        h("button", { type: "submit", class: "primary" }, "Save")));
    form.addEventListener("submit", save);
    return form;
  });
}

// ---------- Connections ----------

const STATUS_BADGE = {
  active: ["ok", "Connected"], needs_reauth: ["crit", "! Re-link needed"],
  error: ["crit", "! Error"], disabled: ["", "Disabled"],
};

async function renderConnections() {
  const [connections, runs] = await Promise.all([
    api("/connections"), api("/sync/runs", { query: { limit: 15 } }),
  ]);
  const names = Object.fromEntries(connections.map((c) => [c.id, c.name]));

  const syncAll = h("button", { type: "button", disabled: !connections.length, onclick: async () => {
    syncAll.disabled = true;
    try {
      const results = await api("/connections/sync", { method: "POST", query: { force: true } });
      toast(results.map((r) => `${names[r.connection_id] ?? "Sync"}: ${r.status}${r.snapshots_added ? `, ${r.snapshots_added} new balance(s)` : ""}`).join(" · ") || "Nothing to sync");
      renderConnections();
    } catch (err) { reportError(err); syncAll.disabled = false; }
  } }, "Sync now");

  const connectionCards = connections.map((c) => {
    const [cls, label] = STATUS_BADGE[c.status] ?? ["", c.status];
    return h("div", { class: "card stack" },
      h("div", { class: "row spread" },
        h("div", {}, h("h2", {}, c.name), h("div", { class: "muted small" },
          `SimpleFIN · ${c.account_ids.length} account(s) · last synced ${timeAgo(c.last_synced_at)}`)),
        h("span", { class: `badge ${cls}` }, label)),
      (c.errors ?? []).length ? h("ul", { class: "small" }, ...c.errors.map((e) => h("li", {}, e.message))) : null,
      c.status === "needs_reauth" && h("p", { class: "small" },
        "Create a new setup token in SimpleFIN Bridge, connect it below, then remove this connection."),
      h("div", { class: "row" },
        h("button", { type: "button", class: "ghost danger", onclick: async () => {
          const ok = await confirmDialog(`Remove ${c.name}?`,
            "The app forgets this SimpleFIN access and archives its accounts (their history is kept). Also revoke it in SimpleFIN Bridge so the old access stops working.",
            "Remove", true);
          if (!ok) return;
          try { await api(`/connections/${c.id}`, { method: "DELETE" }); toast("Connection removed"); renderConnections(); }
          catch (err) { reportError(err); }
        } }, "Remove")));
  });

  // Connect form: the setup token is one-time use and is never stored.
  const token = h("textarea", { required: true, spellcheck: "false", autocomplete: "off",
    placeholder: "Paste the setup token from SimpleFIN Bridge" });
  const connName = h("input", { maxlength: 120, value: "SimpleFIN" });
  const connError = h("p", { class: "form-error", role: "alert" });
  const connectBtn = h("button", { type: "submit", class: "primary" }, "Connect");
  const connectForm = h("form", { class: "stack" },
    h("label", { class: "field" }, "Setup token", token),
    h("label", { class: "field" }, "Name", connName),
    connError, h("div", {}, connectBtn));
  connectForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    connectBtn.disabled = true;
    connError.textContent = "";
    try {
      const res = await api("/connections/simplefin", { method: "POST",
        body: { setup_token: token.value.trim(), name: connName.value || "SimpleFIN" } });
      token.value = "";
      toast(`Connected: ${res.sync.accounts_created} account(s) found`);
      location.hash = "#/accounts";
    } catch (err) {
      reportError(err, connError);
    } finally {
      connectBtn.disabled = false;
    }
  });

  const steps = h("ol", { class: "small muted" },
    h("li", {}, "In SimpleFIN Bridge (", h("a", { href: "https://beta-bridge.simplefin.org", target: "_blank", rel: "noopener noreferrer" }, "beta-bridge.simplefin.org"),
      "), link your banks, then create a setup token for this app."),
    h("li", {}, "Paste it here right away. It works once; this server exchanges it and stores only an encrypted credential."),
    h("li", {}, "Check the account types it guessed on the Accounts page."));

  view.replaceChildren(h("div", { class: "stack" },
    h("div", { class: "row spread" }, h("h1", {}, "Connections"), syncAll),
    ...connectionCards,
    connections.length
      ? h("section", { class: "card stack" },
          h("p", { class: "small" }, "You're connected. The connection is saved (encrypted) and survives restarts; "
            + "you never need to paste a setup token again for it."),
          h("p", { class: "small muted" }, "Linked a new bank in SimpleFIN Bridge? It's added automatically on the next sync. "
            + "Press Sync now to get it right away."),
          h("details", {},
            h("summary", { class: "small" }, "Connect a second SimpleFIN account"),
            h("div", { class: "stack details-body" },
              h("p", { class: "small muted" }, "Only needed for a different SimpleFIN Bridge login (for example a partner's). "
                + "If you're replacing a connection that needs re-authorizing, connect the new token here, then remove the old one."),
              steps,
              connectForm)))
      : h("section", { class: "card stack" },
          h("h2", {}, "Connect SimpleFIN"),
          steps,
          connectForm),
    h("section", { class: "card" },
      h("header", {}, h("h2", {}, "Recent syncs")),
      runs.length ? h("table", {},
        h("thead", {}, h("tr", {}, h("th", {}, "When"), h("th", {}, "Connection"), h("th", {}, "Trigger"),
          h("th", {}, "Result"), h("th", { class: "num" }, "New balances"))),
        h("tbody", {}, ...runs.map((r) => h("tr", {},
          h("td", {}, new Date(r.started_at).toLocaleString()),
          h("td", {}, names[r.connection_id] ?? "—"),
          h("td", { class: "muted" }, r.trigger),
          h("td", {}, h("span", { class: `badge ${r.problem ? "crit" : r.status === "ok" ? "ok" : "warn"}`, title: r.message ?? "" },
            r.problem ? `! ${r.status}` : r.status)),
          h("td", { class: "num" }, r.snapshots_added)))))
        : h("div", { class: "empty" }, "No syncs yet.")),
  ));
}

// ---------- Settings ----------

async function renderSettings() {
  const [status, sec, phones] = await Promise.all([api("/sync/status"), api("/auth/security"), api("/widget/tokens")]);
  const job = status.jobs[0];

  const testAlert = h("button", { type: "button", disabled: !status.alerts_configured, onclick: async () => {
    try {
      const r = await api("/sync/test-alert", { method: "POST" });
      toast(r.delivered ? "Test alert sent" : "Alert couldn't be delivered; check NETWORTH_ALERT_URL");
    } catch (err) { reportError(err); }
  } }, "Send test alert");

  view.replaceChildren(h("div", { class: "stack" },
    h("h1", {}, "Settings"),
    h("section", { class: "card stack" },
      h("h2", {}, "Sign-in"),
      h("p", { class: "small" }, sec.totp_enabled
        ? "Signing in requires your password and a code from your authenticator app."
        : "Signing in uses only a password. Adding authenticator-app codes is strongly recommended."),
      h("div", { class: "row" },
        h("button", { type: "button", onclick: changePassword }, "Change password"),
        sec.totp_enabled
          ? h("button", { type: "button", class: "danger", onclick: disableTotp }, "Turn off authenticator codes")
          : h("button", { type: "button", class: "primary", onclick: enableTotp }, "Set up authenticator codes"),
        h("button", { type: "button", class: "ghost", onclick: async () => {
          const ok = await confirmDialog("Sign out everywhere?",
            "Every browser signed in to this app, including this one, will need to sign in again.", "Sign out everywhere");
          if (!ok) return;
          try { await api("/auth/logout-everywhere", { method: "POST" }); showLogin(); } catch (err) { reportError(err); }
        } }, "Sign out everywhere"))),
    h("section", { class: "card stack" },
      h("h2", {}, "Encryption key"),
      sec.key_source === "file"
        ? h("p", { class: "small" }, "Bank connections are encrypted with a key stored in ", h("code", {}, sec.key_file),
            ". Back up that file somewhere other than your database backups. Without it, you'd have to reconnect your banks.")
        : h("p", { class: "small" }, "Bank connections are encrypted with the key in NETWORTH_SECRET_KEY. Keep a backup of it outside the database.")),
    h("section", { class: "card stack" },
      h("h2", {}, "Automatic sync"),
      h("p", { class: "small" }, status.scheduler_running
        ? `Every ${job.interval_hours} h. Last run ${timeAgo(job.last_run)}${job.last_ok === false ? " (failed)" : ""}; next ${job.next_run ? new Date(job.next_run).toLocaleString() : "soon"}.`
        : "The scheduler isn't running. Balances only update when you press Sync now on the Connections page."),
      h("p", { class: "small muted" }, status.alerts_configured
        ? "Failure alerts are on."
        : "Failure alerts are off. Set NETWORTH_ALERT_URL (e.g. an ntfy.sh topic) to get a phone notification when a sync breaks."),
      h("div", {}, testAlert)),
    h("section", { class: "card stack" },
      h("h2", {}, "Phones and wall displays"),
      h("p", { class: "small" }, "Show your net worth on an Android home screen or a screen on your wall. Each one gets its own "
        + "read-only key: it can see the totals and nothing else, and you can remove it here at any time."),
      phones.length
        ? h("table", { class: "table" },
            h("thead", {}, h("tr", {}, h("th", {}, "Name"), h("th", {}, "Added"), h("th", {}, "Last update"), h("th", {}))),
            h("tbody", {}, ...phones.map((p) => h("tr", {},
              h("td", {}, p.name),
              h("td", {}, localDate(p.created_at)),
              h("td", {}, p.last_used_at ? timeAgo(p.last_used_at) : "Never"),
              h("td", { class: "num" }, h("button", { type: "button", class: "ghost danger", onclick: () => removePhone(p) }, "Remove"))))))
        : h("p", { class: "small muted" }, "Nothing paired yet."),
      h("div", { class: "row" },
        h("button", { type: "button", class: "primary", onclick: pairPhone }, "Pair a phone"),
        h("button", { type: "button", onclick: addDisplay }, "Add a wall display"))),
  ));

  async function removePhone(p) {
    const ok = await confirmDialog(`Remove ${p.name}?`, "It will stop updating and show that it needs pairing again.", "Remove", true);
    if (!ok) return;
    try { await api(`/widget/tokens/${p.id}`, { method: "DELETE" }); toast("Phone removed"); renderSettings(); }
    catch (err) { reportError(err); }
  }

  function addDisplay() {
    openDialog("Add a wall display", (close) => {
      const name = h("input", { type: "text", value: "Wall display", maxlength: 80, required: true });
      const error = h("p", { class: "form-error", role: "alert" });
      const form = h("form", { class: "stack" },
        h("label", { class: "field" }, "Name", name),
        h("p", { class: "small muted" }, "You'll get a link to open on the device that drives the screen: an old tablet, "
          + "a Fire TV or Chromecast browser, or a Raspberry Pi running Chromium in kiosk mode."),
        error,
        h("div", { class: "dialog-actions" },
          h("button", { type: "button", onclick: () => close() }, "Cancel"),
          h("button", { type: "submit", class: "primary" }, "Create link")));
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        try {
          const r = await api("/widget/tokens", { method: "POST", body: { name: name.value } });
          const link = `${location.origin}/display#k=${r.token}`;
          const field = h("input", { type: "text", value: link, readonly: true, spellcheck: false });
          form.replaceWith(h("div", { class: "stack" },
            h("p", { class: "small" }, "Open this link on the display. It shows your net worth full screen, refreshes every 5 minutes, "
              + "and keeps the screen awake where the browser allows."),
            field,
            h("div", { class: "row" }, h("button", { type: "button", onclick: async () => {
              try { await navigator.clipboard.writeText(link); toast("Link copied"); } catch { field.select(); }
            } }, "Copy link")),
            h("p", { class: "small muted" }, "This link is shown only once. If the display is on another device, use an address "
              + "that device can reach instead of this one (for example your Tailscale name). Anyone with the link can see your totals until you remove it."),
            h("div", { class: "dialog-actions" }, h("button", { type: "button", class: "primary", onclick: () => { close(); renderSettings(); } }, "Done"))));
        } catch (err) { reportError(err, error); }
      });
      return form;
    });
  }

  function pairPhone() {
    openDialog("Pair a phone", (close) => {
      const name = h("input", { type: "text", value: "Phone", maxlength: 80, required: true });
      const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
      const url = h("input", { type: "url", value: loopback ? "" : location.origin, required: true, spellcheck: false,
        placeholder: "http://192.168.1.20:8000" });
      const error = h("p", { class: "form-error", role: "alert" });
      const form = h("form", { class: "stack" },
        h("label", { class: "field" }, "Name", name),
        h("label", { class: "field" }, "Address your phone uses to reach this server", url),
        h("p", { class: "small muted" }, "Use the address that works on your phone: for example your Tailscale name, "
          + "or this computer's network address like http://192.168.1.20:8000. \"localhost\" won't work from a phone."),
        error,
        h("div", { class: "dialog-actions" },
          h("button", { type: "button", onclick: () => close() }, "Cancel"),
          h("button", { type: "submit", class: "primary" }, "Create pairing code")));
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        try {
          const r = await api("/widget/tokens", { method: "POST", body: { name: name.value, server_url: url.value } });
          form.replaceWith(h("div", { class: "stack" },
            h("p", { class: "small" }, "Scan this with your phone's camera. It opens the Net Worth widget app with everything filled in."),
            h("img", { class: "qr", src: r.qr_svg, width: 220, height: 220, alt: "Pairing QR code" }),
            h("details", {}, h("summary", { class: "small" }, "Enter it by hand instead"),
              h("p", { class: "small" }, "Server: ", h("code", {}, url.value.replace(/\/+$/, ""))),
              h("p", { class: "small" }, "Key: ", h("code", {}, r.token))),
            h("p", { class: "small muted" }, "This code is shown only once. Anyone who scans it can see your totals until you remove the phone."),
            h("div", { class: "dialog-actions" }, h("button", { type: "button", class: "primary", onclick: () => { close(); renderSettings(); } }, "Done"))));
        } catch (err) { reportError(err, error); }
      });
      return form;
    });
  }

  function reauthFields() {
    const password = h("input", { type: "password", autocomplete: "current-password", required: true });
    const code = h("input", { type: "text", inputmode: "numeric", autocomplete: "one-time-code", pattern: "[0-9]{6}",
      maxlength: 6, required: sec.totp_enabled });
    return { password, code, nodes: [h("label", { class: "field" }, "Current password", password),
      sec.totp_enabled && h("label", { class: "field" }, "Authenticator code", code)] };
  }

  function changePassword() {
    openDialog("Change password", (close) => {
      const cur = reauthFields();
      const next = h("input", { type: "password", autocomplete: "new-password", minlength: 12, required: true });
      const repeat = h("input", { type: "password", autocomplete: "new-password", required: true });
      const error = h("p", { class: "form-error", role: "alert" });
      const form = h("form", { class: "stack" }, ...cur.nodes,
        h("label", { class: "field" }, "New password (at least 12 characters)", next),
        h("label", { class: "field" }, "Repeat new password", repeat),
        h("p", { class: "muted small" }, "Other browsers will be signed out."),
        error,
        h("div", { class: "dialog-actions" },
          h("button", { type: "button", onclick: () => close() }, "Cancel"),
          h("button", { type: "submit", class: "primary" }, "Change password")));
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        if (next.value !== repeat.value) { error.textContent = "The new passwords don't match."; return; }
        try {
          await api("/auth/password", { method: "POST", body: {
            current_password: cur.password.value, code: cur.code.value || null, new_password: next.value } });
          close();
          toast("Password changed");
        } catch (err) { reportError(err, error); }
      });
      return form;
    });
  }

  async function enableTotp() {
    let begin;
    try { begin = await api("/auth/totp/begin", { method: "POST" }); } catch (err) { return reportError(err); }
    openDialog("Set up authenticator codes", (close) => {
      const code = h("input", { type: "text", inputmode: "numeric", autocomplete: "one-time-code", pattern: "[0-9]{6}",
        maxlength: 6, required: true });
      const error = h("p", { class: "form-error", role: "alert" });
      const form = h("form", { class: "stack" },
        h("p", { class: "small" }, "Scan this with an authenticator app (Google Authenticator, Aegis, 1Password, …):"),
        h("img", { src: begin.qr_svg, alt: "QR code for your authenticator app", width: 200, height: 200, class: "qr" }),
        h("p", { class: "small muted" }, "Or enter this key: ", h("code", {}, begin.secret)),
        h("label", { class: "field" }, "Then type the 6-digit code it shows", code),
        h("p", { class: "muted small" }, "Other browsers will be signed out. If you lose your phone, turn codes off from the server with: ",
          h("code", {}, "uv run python -m app.cli disable-totp")),
        error,
        h("div", { class: "dialog-actions" },
          h("button", { type: "button", onclick: () => close() }, "Cancel"),
          h("button", { type: "submit", class: "primary" }, "Turn on")));
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        try {
          await api("/auth/totp/confirm", { method: "POST", body: { code: code.value } });
          close();
          toast("Authenticator codes are on");
          renderSettings();
        } catch (err) { reportError(err, error); }
      });
      queueMicrotask(() => code.focus());
      return form;
    });
  }

  function disableTotp() {
    openDialog("Turn off authenticator codes", (close) => {
      const cur = reauthFields();
      const error = h("p", { class: "form-error", role: "alert" });
      const form = h("form", { class: "stack" },
        h("p", { class: "small" }, "Signing in will need only your password. Confirm it's you:"),
        ...cur.nodes, error,
        h("div", { class: "dialog-actions" },
          h("button", { type: "button", onclick: () => close() }, "Cancel"),
          h("button", { type: "submit", class: "primary danger" }, "Turn off")));
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        try {
          await api("/auth/totp/disable", { method: "POST", body: { password: cur.password.value, code: cur.code.value || null } });
          close();
          toast("Authenticator codes are off");
          renderSettings();
        } catch (err) { reportError(err, error); }
      });
      return form;
    });
  }
}

// ---------- Boot ----------

document.getElementById("logout").addEventListener("click", async () => {
  try { await api("/auth/logout", { method: "POST" }); } catch { /* signed out anyway */ }
  showLogin();
});

let resizeTimer;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => !topbar.hidden && ({ overview: renderOverview, history: renderHistory }[currentRoute()]?.().catch(reportError)), 200);
});
window.addEventListener("hashchange", () => !topbar.hidden && route());

async function start() {
  const me = await api("/auth/me").catch(() => ({ signed_in: false }));
  if (!me.signed_in) return showLogin();
  topbar.hidden = false;
  route();
}

start();
