"use strict";
// The Challenge tab: who spent less each day, you or a paired friend. Uses $, el, call, fmt, guarded and
// showDay from admin.js. The tab loads when it's opened, since it may first read your friends' Workers.

const CHALLENGE_DAYS_SHOWN = 14;
const CHART_DAYS = 30;

const addDays = (day, n) => {
  const d = new Date(day + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const shortDay = (day) => new Date(day + "T12:00:00").toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
const ago = (sec) => {
  const min = Math.round((Date.now() / 1000 - sec) / 60);
  return min < 2 ? "just now" : min < 90 ? `${min} minutes ago` : new Date(sec * 1000).toLocaleString();
};

const WHY = {
  spent: "Counted", refund: "Refund, takes off", transfer: "Transfer between your accounts, not counted",
  deposit: "Money in, not counted", skipped: "You chose not to count it",
};

let challenge = null;
let challengeBusy = false;
const basisChoice = new Map(); // friend id -> "pct" or "spent", for this visit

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

/** Each day both of you have a score for: yours, theirs, and who spent less. */
function compareDays(mine, feed, basis, settledThrough) {
  const theirs = new Map(feed.days.map((d) => [d.day, d]));
  return mine.flatMap((d) => {
    const t = theirs.get(d.day);
    if (!t) return [];
    const a = d[basis], b = t[basis];
    const result = a == null || b == null ? null : a < b ? "win" : a > b ? "loss" : "tie";
    return [{ day: d.day, a, b, result, settled: d.day <= settledThrough }];
  });
}

function tally(rows, from) {
  const t = { win: 0, loss: 0, tie: 0 };
  for (const r of rows) if (r.settled && r.result && r.day >= from) t[r.result]++;
  return t;
}

function streak(rows) {
  const done = rows.filter((r) => r.settled && r.result).reverse();
  if (!done.length || done[0].result === "tie") return null;
  let n = 0;
  while (n < done.length && done[n].result === done[0].result) n++;
  return { who: done[0].result, n };
}

const svgEl = (tag, attrs, ...kids) => {
  const e = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  e.append(...kids);
  return e;
};

/** Both of you over the last 30 days. A gap means a day without a score. */
function challengeChart(rows, show, theirName) {
  const W = 600, H = 170, L = 56, R = 8, T = 10, B = 22;
  const days = rows.slice(-CHART_DAYS);
  if (days.length < 2) return null;
  const values = days.flatMap((r) => [r.a, r.b]).filter((v) => v != null);
  const max = Math.max(1, ...values);
  const x = (i) => L + (i / (days.length - 1)) * (W - L - R);
  const y = (v) => T + (1 - v / max) * (H - T - B);
  const path = (key) => {
    let d = "", pen = false;
    days.forEach((r, i) => {
      if (r[key] == null) { pen = false; return; }
      d += (pen ? "L" : "M") + x(i).toFixed(1) + "," + y(r[key]).toFixed(1);
      pen = true;
    });
    return d;
  };
  const label = `Last ${days.length} days, you and ${theirName}`;
  return svgEl("svg", { class: "challenge-chart", viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": label },
    svgEl("title", {}, label),
    ...[0, 0.5, 1].flatMap((f) => [
      svgEl("line", { class: "grid", x1: L, x2: W - R, y1: y(max * f), y2: y(max * f) }),
      svgEl("text", { x: L - 6, y: y(max * f) + 4, "text-anchor": "end" }, show(Math.round(max * f))),
    ]),
    svgEl("text", { x: L, y: H - 4 }, shortDay(days[0].day)),
    svgEl("text", { x: W - R, y: H - 4, "text-anchor": "end" }, shortDay(days[days.length - 1].day)),
    svgEl("path", { class: "line s1", d: path("a") }),
    svgEl("path", { class: "line s2", d: path("b") }));
}

function friendCard(f, c) {
  const feed = f.feed;
  const head = el("div", { class: "friend-head" },
    el("h3", {}, f.name),
    el("span", { class: "muted small" }, f.error ? "" : f.fetched_at ? "updated " + ago(f.fetched_at) : ""),
    el("button", { type: "button", class: "secondary", onclick: reload(() => call("POST", `/api/friends/${f.id}/refresh`)) }, "Refresh"));
  const parts = [head];
  if (f.error) parts.push(el("p", { class: "status", role: "alert" }, f.error));

  if (feed) {
    const dollars = f.share_spent && feed.share_spent;
    const basis = dollars && basisChoice.get(f.id) === "spent" ? "spent" : "pct";
    const show = basis === "spent" ? fmt : (v) => v + "%";
    const showScore = (v) => (v == null ? "–" : basis === "spent" ? fmt(v) : v + "% of usual");
    const settled = [c.settled_through, feed.settled_through].filter(Boolean).sort()[0] || c.settled_through;
    const rows = compareDays(c.days, feed, basis, settled);

    if (dollars) {
      const pick = el("select", { "aria-label": "Compare by", onchange: () => { basisChoice.set(f.id, pick.value); renderChallenge(); } },
        el("option", { value: "pct" }, "Compared with each person's usual day"),
        el("option", { value: "spent" }, "Dollars spent"));
      pick.value = basis;
      parts.push(el("div", { class: "row" }, pick));
    } else {
      parts.push(el("p", { class: "muted small" }, "Scored by spending compared with each person's usual day (the average of the 30 days before). Lower wins. If you both share dollars, you can also compare those."));
    }

    const s = streak(rows);
    const board = (label, from) => {
      const t = tally(rows, from);
      return el("div", { class: "score" }, el("span", { class: "muted small" }, label),
        el("b", {}, `${t.win}–${t.loss}`), el("small", { class: "muted" }, t.tie ? `${t.tie} tied` : "\u00a0"));
    };
    parts.push(el("div", { class: "scores" },
      board("Last 7 days", addDays(settled, -6)), board("Last 30 days", addDays(settled, -29)), board("All", "")));
    parts.push(el("p", { class: "small" }, s
      ? (s.who === "win" ? `You've spent less ${s.n} day${s.n > 1 ? "s" : ""} in a row.` : `${f.name} has spent less ${s.n} day${s.n > 1 ? "s" : ""} in a row.`)
      : rows.some((r) => r.settled && r.result) ? "No streak right now." : "No days to score yet. Scores start once you both have 7 days of transactions."));

    const chart = challengeChart(rows, show, f.name);
    if (chart) parts.push(chart, el("p", { class: "legend small" }, el("span", { class: "s1" }, "You"), el("span", { class: "s2" }, f.name)));

    const RESULT = { win: "You", loss: f.name, tie: "Tie" };
    parts.push(el("ul", { class: "list small" }, ...rows.slice(-CHALLENGE_DAYS_SHOWN).reverse().map((r) => el("li", {},
      el("span", { class: "name" }, shortDay(r.day), el("small", {}, r.settled ? "" : "still coming in")),
      el("span", { class: "versus" }, `You ${showScore(r.a)} · ${f.name} ${showScore(r.b)}`),
      el("b", { class: r.result === "win" ? "pos" : r.result === "loss" ? "neg" : "muted" }, r.result ? RESULT[r.result] : "–")))));
  } else if (!f.error) {
    parts.push(el("p", { class: "muted small" }, "Waiting for their first update."));
  }

  const share = el("input", { type: "checkbox" });
  share.checked = f.share_spent;
  share.addEventListener("change", reload(() => call("PATCH", `/api/friends/${f.id}`, { share_spent: share.checked })));
  parts.push(el("details", { class: "small" }, el("summary", {}, "What " + f.name + " sees"),
    el("p", { class: "muted" }, "Always: each day's spending as a percent of your usual day. Never your accounts, transactions, balances or net worth."),
    el("label", { class: "check" }, share, "Also share the dollars I spend each day"),
    el("p", { class: "muted" }, "They see changes at their next update, within 2 hours, or when they select Refresh."),
    el("button", { type: "button", class: "danger", onclick: reload(async () => {
      if (!confirm(`Unpair from ${f.name}? Both of you stop seeing each other's scores.`)) return;
      await call("DELETE", `/api/friends/${f.id}`);
    }) }, "Unpair")));
  return el("div", { class: "friend" }, ...parts);
}

function pairingSection(c) {
  const name = el("input", { maxlength: "40", placeholder: "e.g. RJ", required: "" });
  name.value = c.name || "";
  const out = el("div", { class: "secret", hidden: "" });
  const invite = el("textarea", { rows: "3", placeholder: "Paste your friend's invite (starts with nwf1.)", spellcheck: "false", autocomplete: "off" });
  const result = el("p", { class: "small", role: "status" });
  const need = () => { if (!name.value.trim()) { name.focus(); throw new Error("Enter the name your friends will see."); } };
  return el("div", {},
    el("h3", {}, c.friends.length ? "Add another friend" : "Pair with a friend"),
    el("p", { class: "muted small" }, "One of you makes an invite and sends it (by text, for example). The other pastes it. Both of you need this version of the app."),
    el("div", { class: "row" }, field("Your name, as friends see it", name)),
    el("div", { class: "row" },
      el("button", { type: "button", onclick: () => guarded(async () => {
        need();
        const r = await call("POST", "/api/friends/invite", { name: name.value });
        out.replaceChildren(
          el("p", {}, "Send this to your friend. It works once, until " + new Date(r.expires_at * 1000).toLocaleString() + "."),
          el("div", {}, r.invite), copyRow(r.invite, "Copy invite"));
        out.hidden = false;
      }) }, "Create invite"),
      c.invite_expires_at ? el("button", { type: "button", class: "secondary", onclick: reload(() => call("DELETE", "/api/friends/invite")) }, "Cancel waiting invite") : null),
    out,
    invite,
    el("div", { class: "row" }, el("button", { type: "button", onclick: () => guarded(async () => {
      need();
      if (!invite.value.trim()) { invite.focus(); return; }
      result.textContent = "Pairing…";
      try {
        const r = await call("POST", "/api/friends/join", { invite: invite.value, name: name.value });
        invite.value = "";
        result.textContent = `Paired with ${r.name}.`;
      } catch (e) { result.textContent = ""; throw e; }
      await loadChallenge();
    }) }, "Pair with invite")),
    result);
}

function spendingSection(c) {
  const sum = (from) => c.days.filter((d) => d.day >= from).reduce((s, d) => s + d.spent, 0);
  const today = c.days.find((d) => d.day === c.today);
  const parts = [el("h3", {}, "Your spending")];
  if (!c.start) {
    parts.push(el("p", { class: "muted small" }, c.accounts.some((a) => a.counts)
      ? "No transactions yet. They arrive with the next sync."
      : "Choose the accounts that count below."));
  } else {
    parts.push(el("p", {}, `Today ${fmt(today?.spent || 0)}`, today?.pct != null ? ` (${today.pct}% of usual)` : "",
      ` · 7 days ${fmt(sum(addDays(c.today, -6)))} · 30 days ${fmt(sum(addDays(c.today, -29)))}`),
      el("p", { class: "muted small" }, `Since ${showDay(c.start)}. Money out of the accounts below counts, minus refunds. Moves between your own accounts don't count. The last ${3} days can still change as banks post transactions.`));
  }

  parts.push(el("details", { class: "small" }, el("summary", {}, "Accounts that count"),
    el("ul", { class: "list" }, ...c.accounts.map((a) => {
      const box = el("input", { type: "checkbox" });
      box.checked = a.counts;
      box.addEventListener("change", reload(() => call("PATCH", `/api/challenge/accounts/${encodeURIComponent(a.id)}`, { counts: box.checked })));
      return el("li", {},
        el("label", { class: "check name" }, box, a.name, el("small", {}, [a.org, a.automatic ? "chosen automatically" : ""].filter(Boolean).join(" · "))),
        a.automatic ? null : el("button", { type: "button", onclick: reload(() => call("PATCH", `/api/challenge/accounts/${encodeURIComponent(a.id)}`, { counts: null })) }, "Automatic"));
    }))));

  if (c.transactions.length) {
    parts.push(el("details", { class: "small", id: "challenge-txns" }, el("summary", {}, "Transactions, last 30 days"),
      el("ul", { class: "list" }, ...c.transactions.map((t) => {
        const next = t.choice ? null : t.counted_cents ? "skip" : "count";
        return el("li", { class: t.counted_cents ? "" : "off" },
          el("span", { class: "name" }, t.description || "(no description)", el("small", {}, `${showDay(t.day)} · ${t.account} · ${WHY[t.why]}${t.choice ? " (your choice)" : ""}`)),
          el("span", { class: "amt " + (t.amount_cents < 0 ? "neg" : "pos") }, fmt(t.amount_cents)),
          el("button", { type: "button", onclick: reload(() => call("PATCH", `/api/challenge/transactions/${encodeURIComponent(t.id)}`, { choice: next })) },
            next === "skip" ? "Don't count" : next === "count" ? "Count it" : "Automatic"));
      }))));
  }
  return el("div", {}, ...parts);
}

function renderChallenge() {
  const c = challenge;
  const openTxns = $("challenge-txns")?.open;
  $("challenge").replaceChildren(
    ...c.friends.map((f) => friendCard(f, c)),
    pairingSection(c),
    spendingSection(c));
  if (openTxns && $("challenge-txns")) $("challenge-txns").open = true;
}

// Load when the tab is shown, and again after signing in while it's open.
new MutationObserver(() => { if (!$("panel-challenge").hidden) loadChallenge(); })
  .observe($("panel-challenge"), { attributes: true, attributeFilter: ["hidden"] });
document.addEventListener("nw:loaded", () => { if (!$("panel-challenge").hidden) loadChallenge(); });
