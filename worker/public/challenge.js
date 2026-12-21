"use strict";
// The Challenge tab: your spending by category beside a paired friend's, for this or last week or month.
// Uses $, el, call, fmt, guarded, field, copyRow and showDay from admin.js. The tab loads when it's opened,
// since it may first read your friends' Workers.

const PERIOD_LABELS = { this_week: "This week", last_week: "Last week", this_month: "This month", last_month: "Last month" };

const shortDay = (day) => new Date(day + "T12:00:00").toLocaleDateString(undefined, { month: "short", day: "numeric" });
const range = (p) => (p.from === p.to ? shortDay(p.from) : `${shortDay(p.from)} – ${shortDay(p.to)}`);
const ago = (sec) => {
  const min = Math.round((Date.now() / 1000 - sec) / 60);
  return min < 2 ? "just now" : min < 90 ? `${min} minutes ago` : new Date(sec * 1000).toLocaleString();
};
const host = (url) => { try { return new URL(url).host; } catch { return url; } };
const dollars = (cents) => (cents >= 100000 ? "$" + Math.round(cents / 100).toLocaleString() : fmt(cents));

/** A bar's filled part. Set through the style property: the page's CSP blocks style attributes. */
function fill(fraction) {
  const e = el("span", { class: "fill" });
  e.style.width = Math.max(0, Math.min(1, fraction)) * 100 + "%";
  return e;
}

const WHY = {
  spent: "Counted", refund: "Refund, takes off", transfer: "Transfer between your accounts, not counted",
  deposit: "Money in, not counted", skipped: "You chose not to count it",
};

let challenge = null;
let challengeBusy = false;
let period = "this_week";

async function loadChallenge() {
  if (challengeBusy) return;
  challengeBusy = true;
  try {
    if (!challenge) $("challenge").replaceChildren(el("p", { class: "muted small" }, "Loading…"));
    challenge = await call("GET", "/api/challenge");
    // Previews open across a reload show what your friends see now, after any change you made.
    for (const id of previews.keys()) {
      if (challenge.friends.some((f) => f.id === id)) previews.set(id, await call("GET", `/api/friends/${id}/preview`));
      else previews.delete(id);
    }
    renderChallenge();
  } catch (e) {
    $("challenge").replaceChildren(el("p", { class: "status" }, e.message));
  } finally { challengeBusy = false; }
}

const reload = (fn) => () => guarded(async () => { await fn(); await loadChallenge(); });

/** Who you are to your friends, with a way to change it. */
function identitySection(c) {
  const input = el("input", { maxlength: "40", placeholder: "e.g. Sam", "aria-label": "Your name" });
  input.value = c.name || "";
  const form = el("form", { class: "row", onsubmit: (ev) => {
    ev.preventDefault();
    reload(() => call("PUT", "/api/challenge/name", { name: input.value }))();
  } }, input, el("button", { type: "submit" }, "Save name"));
  form.hidden = !!c.name;
  const line = c.name
    ? el("p", { class: "me" }, "Friends see you as ", el("b", {}, c.name), " ",
      el("button", { type: "button", class: "link", onclick: () => { form.hidden = false; input.focus(); } }, "Change"))
    : el("p", { class: "me" }, "Choose the name your friends will see.");
  return el("div", { class: "section" }, line, form);
}

function periodPicker(c) {
  return el("div", { class: "period-picker", role: "group", "aria-label": "Time period" },
    ...Object.entries(PERIOD_LABELS).map(([key, label]) => el("button", {
      type: "button", "aria-pressed": String(key === period),
      onclick: () => { period = key; renderChallenge(); },
    }, label, el("small", {}, range(c.periods[key])))));
}

/**
 * Two bars per category, yours and theirs, on one scale. `value` picks what's compared from each side's
 * category ({ cents, pct }); `show` formats it.
 */
function compareBars(mine, theirs, theirName, value, show) {
  const names = [...new Set([...mine.map((x) => x.name), ...theirs.map((x) => x.name)])];
  const get = (list, name) => value(list.find((x) => x.name === name)) || 0;
  const rows = names.map((name) => ({ name, a: get(mine, name), b: get(theirs, name) }))
    .sort((x, y) => Math.max(y.a, y.b) - Math.max(x.a, x.b));
  const max = Math.max(1, ...rows.flatMap((r) => [r.a, r.b]));
  const bar = (cls, v, who) => el("div", { class: "bar " + cls },
    fill(v / max), el("span", { class: "val" }, show(v)), el("span", { class: "sr" }, who));
  return el("ul", { class: "compare" }, ...rows.map((r) => el("li", {},
    el("span", { class: "cat" }, r.name),
    el("div", { class: "bars" }, bar("s1", r.a, "You"), bar("s2", r.b, theirName)))));
}

// The net worth chart: how far back it goes, shared by every friend's card.
const NW_RANGES = { "3M": 91, "1Y": 366, All: Infinity };
let nwRange = "1Y";
const NW = { width: 600, height: 160, pad: 6 };

function svgEl(tag, attrs = {}, ...kids) {
  const e = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  e.append(...kids);
  return e;
}

/**
 * Each side's net worth over the chosen range, on one scale, with where each started and ended. `theirs` is
 * the other side's trend; `mine` is the viewer's own, or null.
 */
function networthSection(theirs, theirName, mine, note) {
  const last = theirs[theirs.length - 1][0];
  const days = NW_RANGES[nwRange];
  const from = days === Infinity ? "" : new Date(Date.parse(last + "T00:00:00Z") - days * 86400000).toISOString().slice(0, 10);
  const series = [
    { who: theirName, cls: "s2", points: theirs.filter(([d]) => d >= from) },
    ...(mine?.length ? [{ who: "You", cls: "s1", points: mine.filter(([d]) => d >= from) }] : []),
  ].filter((s) => s.points.length);
  const all = series.flatMap((s) => s.points);
  const t = (d) => Date.parse(d + "T00:00:00Z");
  const start = Math.min(...all.map(([d]) => t(d))), end = Math.max(...all.map(([d]) => t(d)));
  const min = Math.min(...all.map((p) => p[1])), max = Math.max(...all.map((p) => p[1]));
  const { width, height, pad } = NW;
  const x = (d) => (end > start ? pad + ((t(d) - start) / (end - start)) * (width - 2 * pad) : width - pad);
  const y = (v) => (max > min ? height - pad - ((v - min) / (max - min)) * (height - 2 * pad) : height / 2);
  const change = (s) => {
    const a = s.points[0][1], b = s.points[s.points.length - 1][1];
    return `${fmt(b)} (${b >= a ? "+" : ""}${fmt(b - a)} since ${shortDay(s.points[0][0])})`;
  };
  const label = series.map((s) => `${s.who}: ${change(s)}`).join(". ");
  const chart = svgEl("svg", { class: "nw-chart", viewBox: `0 0 ${width} ${height}`, preserveAspectRatio: "none", role: "img", "aria-label": label },
    svgEl("title", {}, label),
    ...(min < 0 && max > 0 ? [svgEl("line", { class: "zero", x1: 0, x2: width, y1: y(0), y2: y(0) })] : []),
    ...series.map((s) => svgEl("polyline", { class: s.cls, points: s.points.map(([d, v]) => x(d).toFixed(1) + "," + y(v).toFixed(1)).join(" ") })));

  return el("div", { class: "networth" },
    el("div", { class: "nw-head" },
      el("h4", {}, "Net worth"),
      el("div", { class: "nw-ranges", role: "group", "aria-label": "Net worth range" }, ...Object.keys(NW_RANGES).map((name) =>
        el("button", { type: "button", "aria-pressed": String(name === nwRange), onclick: () => { nwRange = name; renderChallenge(); } }, name)))),
    el("div", { class: "totals" }, ...[...series].reverse().map((s) =>
      el("div", { class: s.cls }, el("small", {}, s.who), el("b", {}, fmt(s.points[s.points.length - 1][1])),
        el("small", {}, change(s).replace(/^\S+ /, ""))))),
    chart,
    note ? el("p", { class: "muted small" }, note) : null);
}

/**
 * The spending comparison for the chosen period. `mine` is the viewer's own period and `theirs` the other
 * side's from their feed. Dollars are compared only when both sides have them (a period's total is there
 * only when its dollars are shared).
 */
function spendingCompare(mine, theirs, theirName) {
  const out = [];
  const inDollars = theirs.total != null && mine.total != null;
  if (inDollars) {
    out.push(el("div", { class: "totals" },
      el("div", { class: "s1" }, el("small", {}, "You"), el("b", {}, fmt(mine.total))),
      el("div", { class: "s2" }, el("small", {}, theirName), el("b", {}, fmt(theirs.total)))));
  } else {
    out.push(el("p", { class: "muted small" }, `${theirName} shares percentages only, so this compares how each of you split your spending.${mine.total != null ? ` You spent ${fmt(mine.total)}.` : ""}`));
  }
  if (!mine.categories.length && !theirs.categories.length) {
    out.push(el("p", { class: "muted small" }, "No spending from either of you in this period yet."));
  } else {
    out.push(inDollars
      ? compareBars(mine.categories, theirs.categories, theirName, (x) => x?.cents, dollars)
      : compareBars(mine.categories, theirs.categories, theirName, (x) => x?.pct, (v) => v + "%"));
    out.push(el("p", { class: "legend small" }, el("span", { class: "s1" }, "You"), el("span", { class: "s2" }, theirName)));
  }
  return out;
}

// Friends whose view you're previewing, by id, with your feed as their Worker gets it.
const previews = new Map();

/**
 * The card as your friend sees it on their Challenge tab: you, as their Worker reads you, against them.
 * Their own side is drawn from what they share with you, so it can have less than their screen does.
 */
function previewCard(f, c, mine) {
  const me = c.name || "Friend";
  const theirSide = f.feed?.periods?.[period];
  const parts = [el("div", { class: "friend-head" },
    el("div", {},
      el("p", { class: "label" }, `Preview · what ${f.name} sees`),
      el("h3", {}, "You vs ", el("span", { class: "them" }, me)),
      el("small", { class: "muted" }, `"You" here is ${f.name}`)),
    el("button", { type: "button", class: "secondary", onclick: () => { previews.delete(f.id); renderChallenge(); } }, "Back to my view"))];
  const yours = mine.periods[period];
  if (yours && theirSide) parts.push(...spendingCompare(theirSide, yours, me));
  else if (yours) parts.push(el("p", { class: "muted small" }, `${f.name} hasn't shared spending with you yet, so their side can't be shown here.`));
  if (mine.networth?.trend?.length) {
    parts.push(networthSection(mine.networth.trend, me, f.feed?.networth?.trend,
      f.feed?.networth ? null : `${f.name} doesn't share their net worth with you, so only yours is shown.`));
  } else {
    parts.push(el("p", { class: "muted small" }, `${f.name} doesn't see your net worth. Turn it on under "What you share with ${f.name}".`));
  }
  parts.push(el("p", { class: "muted small" }, `Built from exactly what ${f.name}'s Worker reads from yours. Their side uses what they share with you, so on their screen it may show dollars where this shows percentages. They see changes at their next update (within 2 hours).`));
  return el("div", { class: "friend preview" }, ...parts);
}

function friendCard(f, c) {
  if (previews.has(f.id)) return previewCard(f, c, previews.get(f.id));
  const feed = f.feed;
  const parts = [el("div", { class: "friend-head" },
    el("div", {},
      el("h3", {}, "You vs ", el("span", { class: "them" }, f.name)),
      el("small", { class: "muted" }, host(f.url), f.fetched_at && !f.error ? " · updated " + ago(f.fetched_at) : "")),
    el("div", { class: "row" },
      el("button", { type: "button", class: "secondary", onclick: () => guarded(async () => {
        previews.set(f.id, await call("GET", `/api/friends/${f.id}/preview`));
        renderChallenge();
      }) }, `See what ${f.name} sees`),
      el("button", { type: "button", class: "secondary", onclick: reload(() => call("POST", `/api/friends/${f.id}/refresh`)) }, "Refresh")))];
  if (f.error) parts.push(el("p", { class: "status", role: "alert" }, f.error));

  const theirs = feed?.periods?.[period];
  if (theirs) {
    parts.push(...spendingCompare(c.periods[period], theirs, f.name));
  } else if (!f.error) {
    parts.push(el("p", { class: "muted small" }, `Waiting for ${f.name}'s first update. They may need to update to the latest version.`));
  }
  if (feed?.networth?.trend?.length) {
    parts.push(networthSection(feed.networth.trend, f.name, c.networth,
      f.share_networth ? null : `${f.name} shares their net worth with you. You don't share yours with them; you can below.`));
  }

  const choice = (value, label) => {
    const input = el("input", { type: "radio", name: "share-" + f.id, value });
    input.checked = String(f.share_spent) === value;
    input.addEventListener("change", reload(() => call("PATCH", `/api/friends/${f.id}`, { share_spent: value === "true" })));
    return el("label", { class: "check" }, input, label);
  };
  const nwBox = el("input", { type: "checkbox" });
  nwBox.checked = f.share_networth;
  nwBox.addEventListener("change", reload(async () => {
    if (nwBox.checked && !confirm(`Share your net worth and its history with ${f.name}? They'll see the total each day, not your accounts.`)) { nwBox.checked = false; return; }
    await call("PATCH", `/api/friends/${f.id}`, { share_networth: nwBox.checked });
  }));
  parts.push(el("details", { class: "small" }, el("summary", {}, `What you share with ${f.name}`),
    el("p", { class: "muted" }, `${f.name} sees your spending by category for this and last week and month${f.share_networth ? ", and your net worth and its trend" : ""}. Never your accounts, transactions or balances.`),
    choice("false", "Percentages only (Dining was 22% of my spending)"),
    choice("true", "Dollars too (Dining was $140)"),
    el("label", { class: "check" }, nwBox, "My net worth and its trend (the total each day)"),
    el("p", { class: "muted" }, `${f.name} sees a change at their next update (within 2 hours) or when they select Refresh.`),
    el("button", { type: "button", class: "danger", onclick: reload(async () => {
      if (!confirm(`Unpair from ${f.name}? Neither of you will see the other's spending anymore.`)) return;
      await call("DELETE", `/api/friends/${f.id}`);
    }) }, `Unpair from ${f.name}`)));
  return el("div", { class: "friend" }, ...parts);
}

function pairingSection(c) {
  const out = el("div", { class: "secret", hidden: "" });
  const invite = el("textarea", { rows: "2", placeholder: "Paste the invite your friend sent you (starts with nwf1.)", spellcheck: "false", autocomplete: "off", "aria-label": "Invite from your friend" });
  const result = el("p", { class: "small", role: "status" });
  const needName = () => { if (!c.name) throw new Error("Choose the name your friends will see first."); };
  const body = el("div", {},
    el("p", { class: "muted small" }, "One of you creates an invite and sends it (by text, for example). The other pastes it here. You both need the latest version of the app."),
    el("div", { class: "row" },
      el("button", { type: "button", onclick: () => guarded(async () => {
        needName();
        const r = await call("POST", "/api/friends/invite", { name: c.name });
        out.replaceChildren(
          el("p", {}, `Send this to your friend. It works once, until ${new Date(r.expires_at * 1000).toLocaleString()}.`),
          el("div", {}, r.invite), copyRow(r.invite, "Copy invite"));
        out.hidden = false;
      }) }, "Create invite"),
      c.invite_expires_at ? el("button", { type: "button", class: "secondary", onclick: reload(() => call("DELETE", "/api/friends/invite")) }, "Cancel unused invite") : null),
    out,
    invite,
    el("div", { class: "row" }, el("button", { type: "button", onclick: () => guarded(async () => {
      needName();
      if (!invite.value.trim()) { invite.focus(); return; }
      result.textContent = "Pairing…";
      try {
        const r = await call("POST", "/api/friends/join", { invite: invite.value, name: c.name });
        invite.value = "";
        result.textContent = `Paired with ${r.name}.`;
      } catch (e) { result.textContent = ""; throw e; }
      await loadChallenge();
    }) }, "Pair with this invite")),
    result);
  if (!c.friends.length) return el("div", { class: "section" }, el("h3", {}, "Pair with a friend"), body);
  return el("div", { class: "section" }, el("details", { class: "small" }, el("summary", {}, "Add another friend"), body));
}

function categorySelect(c, t) {
  const pick = el("select", { "aria-label": `Category for ${t.description}` }, ...c.categories.map((name) => el("option", { value: name }, name)));
  pick.value = t.category;
  pick.addEventListener("change", reload(async () => {
    if (!t.merchant) throw new Error("Couldn't tell the merchant from this description.");
    if (!confirm(`Put everything from "${t.merchant}" in ${pick.value}, now and from now on?`)) { pick.value = t.category; return; }
    await call("PUT", "/api/challenge/rules", { transaction: t.id, category: pick.value });
  }));
  return pick;
}

function spendingSection(c) {
  const mine = c.periods[period];
  const parts = [el("h3", {}, `Your spending · ${fmt(mine.total)}`)];
  if (!c.start) {
    parts.push(el("p", { class: "muted small" }, c.accounts.some((a) => a.counts)
      ? "No transactions yet. They arrive with the next sync."
      : "Choose the accounts that count below."));
  } else if (!mine.categories.length) {
    parts.push(el("p", { class: "muted small" }, "Nothing spent in this period yet."));
  } else {
    const max = mine.categories[0].cents;
    parts.push(el("ul", { class: "compare" }, ...mine.categories.map((x) => el("li", {},
      el("span", { class: "cat" }, x.name),
      el("div", { class: "bars" }, el("div", { class: "bar s1" },
        fill(x.cents / max), el("span", { class: "val" }, `${dollars(x.cents)} · ${x.pct}%`)))))));
  }
  parts.push(el("p", { class: "muted small" }, "Money out of the accounts below, minus refunds. Transfers between your own accounts and deposits don't count. Recent days can still change as banks post transactions."));

  if (c.transactions.length) {
    parts.push(el("details", { class: "small", id: "challenge-txns" }, el("summary", {}, "Transactions, last 30 days", el("span", { class: "count" }, String(c.transactions.length))),
      el("ul", { class: "list" }, ...c.transactions.map((t) => {
        const next = t.choice ? null : t.counted_cents ? "skip" : "count";
        return el("li", { class: t.counted_cents ? "" : "off" },
          el("span", { class: "name" }, t.description || "(no description)", el("small", {}, `${showDay(t.day)} · ${t.account} · ${WHY[t.why]}${t.choice ? " (your choice)" : ""}`)),
          el("span", { class: "amt " + (t.amount_cents < 0 ? "neg" : "pos") }, fmt(t.amount_cents)),
          t.counted_cents ? categorySelect(c, t) : null,
          el("button", { type: "button", onclick: reload(() => call("PATCH", `/api/challenge/transactions/${encodeURIComponent(t.id)}`, { choice: next })) },
            next === "skip" ? "Don't count" : next === "count" ? "Count it" : "Automatic"));
      }))));
  }
  if (c.rules.length) {
    parts.push(el("details", { class: "small" }, el("summary", {}, "Your merchant categories", el("span", { class: "count" }, String(c.rules.length))),
      el("ul", { class: "list" }, ...c.rules.map((r) => el("li", {},
        el("span", { class: "name" }, `"${r.pattern}"`, el("small", {}, r.category)),
        el("button", { type: "button", onclick: reload(() => call("DELETE", `/api/challenge/rules/${encodeURIComponent(r.pattern)}`)) }, "Remove"))))));
  }
  parts.push(el("details", { class: "small" }, el("summary", {}, "Accounts that count", el("span", { class: "count" }, `${c.accounts.filter((a) => a.counts).length} of ${c.accounts.length}`)),
    el("ul", { class: "list" }, ...c.accounts.map((a) => {
      const box = el("input", { type: "checkbox" });
      box.checked = a.counts;
      box.addEventListener("change", reload(() => call("PATCH", `/api/challenge/accounts/${encodeURIComponent(a.id)}`, { counts: box.checked })));
      return el("li", {},
        el("label", { class: "check name" }, box, el("span", {}, a.name, el("small", {}, [a.org, a.automatic ? "chosen automatically" : ""].filter(Boolean).join(" · ")))),
        a.automatic ? null : el("button", { type: "button", onclick: reload(() => call("PATCH", `/api/challenge/accounts/${encodeURIComponent(a.id)}`, { counts: null })) }, "Automatic"));
    }))));
  return el("div", { class: "section" }, ...parts);
}

function renderChallenge() {
  const c = challenge;
  // Keep open sections open across a reload.
  const open = new Set([...$("challenge").querySelectorAll("details[open]")].map((d) => d.querySelector("summary")?.firstChild?.textContent));
  $("challenge").replaceChildren(
    identitySection(c),
    periodPicker(c),
    ...c.friends.map((f) => friendCard(f, c)),
    spendingSection(c),
    pairingSection(c));
  for (const d of $("challenge").querySelectorAll("details")) if (open.has(d.querySelector("summary")?.firstChild?.textContent)) d.open = true;
}

// Load when the tab is shown, and again after signing in while it's open.
new MutationObserver(() => { if (!$("panel-challenge").hidden) loadChallenge(); })
  .observe($("panel-challenge"), { attributes: true, attributeFilter: ["hidden"] });
document.addEventListener("nw:loaded", () => { if (!$("panel-challenge").hidden) loadChallenge(); });
