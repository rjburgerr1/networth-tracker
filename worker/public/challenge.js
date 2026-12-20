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

function friendCard(f, c) {
  const feed = f.feed;
  const parts = [el("div", { class: "friend-head" },
    el("div", {},
      el("h3", {}, "You vs ", el("span", { class: "them" }, f.name)),
      el("small", { class: "muted" }, host(f.url), f.fetched_at && !f.error ? " · updated " + ago(f.fetched_at) : "")),
    el("button", { type: "button", class: "secondary", onclick: reload(() => call("POST", `/api/friends/${f.id}/refresh`)) }, "Refresh"))];
  if (f.error) parts.push(el("p", { class: "status", role: "alert" }, f.error));

  const mine = c.periods[period];
  const theirs = feed?.periods?.[period];
  if (theirs) {
    const inDollars = feed.share_spent;
    if (inDollars) {
      parts.push(el("div", { class: "totals" },
        el("div", { class: "s1" }, el("small", {}, "You"), el("b", {}, fmt(mine.total))),
        el("div", { class: "s2" }, el("small", {}, f.name), el("b", {}, fmt(theirs.total ?? 0)))));
    } else {
      parts.push(el("p", { class: "muted small" }, `${f.name} shares percentages only, so this compares how each of you split your spending. You spent ${fmt(mine.total)}.`));
    }
    if (!mine.categories.length && !theirs.categories.length) {
      parts.push(el("p", { class: "muted small" }, "No spending from either of you in this period yet."));
    } else {
      parts.push(inDollars
        ? compareBars(mine.categories, theirs.categories, f.name, (x) => x?.cents, dollars)
        : compareBars(mine.categories, theirs.categories, f.name, (x) => x?.pct, (v) => v + "%"));
      parts.push(el("p", { class: "legend small" }, el("span", { class: "s1" }, "You"), el("span", { class: "s2" }, f.name)));
    }
  } else if (!f.error) {
    parts.push(el("p", { class: "muted small" }, `Waiting for ${f.name}'s first update. They may need to update to the latest version.`));
  }

  const choice = (value, label) => {
    const input = el("input", { type: "radio", name: "share-" + f.id, value });
    input.checked = String(f.share_spent) === value;
    input.addEventListener("change", reload(() => call("PATCH", `/api/friends/${f.id}`, { share_spent: value === "true" })));
    return el("label", { class: "check" }, input, label);
  };
  parts.push(el("details", { class: "small" }, el("summary", {}, `What you share with ${f.name}`),
    el("p", { class: "muted" }, `${f.name} sees your spending by category for this and last week and month. Never your accounts, transactions, balances or net worth.`),
    choice("false", "Percentages only (Dining was 22% of my spending)"),
    choice("true", "Dollars too (Dining was $140)"),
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
    parts.push(el("details", { class: "small", id: "challenge-txns" }, el("summary", {}, "Transactions and categories, last 30 days"),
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
    parts.push(el("details", { class: "small" }, el("summary", {}, "Your merchant categories"),
      el("ul", { class: "list" }, ...c.rules.map((r) => el("li", {},
        el("span", { class: "name" }, `"${r.pattern}"`, el("small", {}, r.category)),
        el("button", { type: "button", onclick: reload(() => call("DELETE", `/api/challenge/rules/${encodeURIComponent(r.pattern)}`)) }, "Remove"))))));
  }
  parts.push(el("details", { class: "small" }, el("summary", {}, "Accounts that count"),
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
  const open = new Set([...$("challenge").querySelectorAll("details[open]")].map((d) => d.querySelector("summary")?.textContent));
  $("challenge").replaceChildren(
    identitySection(c),
    periodPicker(c),
    ...c.friends.map((f) => friendCard(f, c)),
    spendingSection(c),
    pairingSection(c));
  for (const d of $("challenge").querySelectorAll("details")) if (open.has(d.querySelector("summary")?.textContent)) d.open = true;
}

// Load when the tab is shown, and again after signing in while it's open.
new MutationObserver(() => { if (!$("panel-challenge").hidden) loadChallenge(); })
  .observe($("panel-challenge"), { attributes: true, attributeFilter: ["hidden"] });
document.addEventListener("nw:loaded", () => { if (!$("panel-challenge").hidden) loadChallenge(); });
