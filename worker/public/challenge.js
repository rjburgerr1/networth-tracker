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

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const host = (url) => { try { return new URL(url).host; } catch { return url; } };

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

function friendCard(f, c) {
  const feed = f.feed;
  const parts = [el("div", { class: "friend-head" },
    el("div", {},
      el("h3", {}, "You vs ", el("span", { class: "them" }, f.name)),
      el("small", { class: "muted" }, host(f.url), f.fetched_at && !f.error ? " · updated " + ago(f.fetched_at) : "")),
    el("button", { type: "button", class: "secondary", onclick: reload(() => call("POST", `/api/friends/${f.id}/refresh`)) }, "Refresh"))];
  if (f.error) parts.push(el("p", { class: "status", role: "alert" }, f.error));

  if (feed) {
    const dollars = f.share_spent && feed.share_spent;
    const basis = dollars && basisChoice.get(f.id) === "spent" ? "spent" : "pct";
    const show = basis === "spent" ? fmt : (v) => v + "%";
    const showScore = (v) => (v == null ? "–" : basis === "spent" ? fmt(v) : v + "%");
    const settled = [c.settled_through, feed.settled_through].filter(Boolean).sort()[0] || c.settled_through;
    const rows = compareDays(c.days, feed, basis, settled);
    const scored = rows.filter((r) => r.settled && r.result);

    const how = basis === "spent" ? "Fewer dollars spent wins." : "Percent of each person's usual day (their average of the 30 days before). Lower wins.";
    if (dollars) {
      const pick = el("select", { "aria-label": "Compare by", onchange: () => { basisChoice.set(f.id, pick.value); renderChallenge(); } },
        el("option", { value: "pct" }, "Compare: % of usual"),
        el("option", { value: "spent" }, "Compare: dollars"));
      pick.value = basis;
      parts.push(el("div", { class: "how small" }, pick, el("span", { class: "muted" }, how)));
    } else {
      parts.push(el("p", { class: "how muted small" }, how));
    }

    if (!scored.length) {
      parts.push(el("p", { class: "muted small" },
        "No scores yet. Scoring starts once you both have 7 days of transactions, and each day is scored 3 days later, after banks have posted everything."));
    } else {
      const board = (label, from) => {
        const t = tally(rows, from);
        return el("div", { class: "score" }, el("span", { class: "muted small" }, label),
          el("div", { class: "tally" },
            el("span", { class: t.win > t.loss ? "pos" : "" }, el("b", {}, String(t.win)), el("small", {}, "You")),
            el("span", { class: t.loss > t.win ? "neg" : "" }, el("b", {}, String(t.loss)), el("small", {}, f.name))),
          t.tie ? el("small", { class: "muted" }, plural(t.tie, "tie")) : null);
      };
      parts.push(el("div", { class: "scores" },
        board("Last 7 days", addDays(settled, -6)), board("Last 30 days", addDays(settled, -29)), board("All time", "")));
      const s = streak(rows);
      parts.push(el("p", { class: "small" }, s
        ? (s.who === "win" ? `You've spent less ${plural(s.n, "day")} in a row.` : `${f.name} has spent less ${plural(s.n, "day")} in a row.`)
        : "No streak right now."));

      const chart = challengeChart(rows, show, f.name);
      if (chart) parts.push(chart, el("p", { class: "legend small" }, el("span", { class: "s1" }, "You"), el("span", { class: "s2" }, f.name)));

      const RESULT = { win: "You", loss: f.name, tie: "Tie" };
      parts.push(el("details", { class: "small" }, el("summary", {}, "Day by day"),
        el("ul", { class: "list" }, ...rows.slice(-CHALLENGE_DAYS_SHOWN).reverse().map((r) => el("li", {},
          el("span", { class: "name" }, shortDay(r.day), el("small", {}, r.settled ? "" : "not scored yet")),
          el("span", { class: "versus" }, `You ${showScore(r.a)} · ${f.name} ${showScore(r.b)}`),
          el("b", { class: r.result === "win" && r.settled ? "pos" : r.result === "loss" && r.settled ? "neg" : "muted" },
            r.settled && r.result ? RESULT[r.result] : "–"))))));
    }

  } else if (!f.error) {
    parts.push(el("p", { class: "muted small" }, `Waiting for ${f.name}'s first update.`));
  }

  const share = el("input", { type: "checkbox" });
  share.checked = f.share_spent;
  share.addEventListener("change", reload(() => call("PATCH", `/api/friends/${f.id}`, { share_spent: share.checked })));
  parts.push(el("details", { class: "small" }, el("summary", {}, `What you share with ${f.name}`),
    el("p", { class: "muted" }, `${f.name} always sees how much each of your days was compared with your usual day, as a percent. Never your accounts, transactions, balances or net worth.`),
    el("label", { class: "check" }, share, `Also show ${f.name} the dollars I spend each day`),
    el("p", { class: "muted" }, `${f.name} sees a change at their next update (within 2 hours) or when they select Refresh.`),
    el("button", { type: "button", class: "danger", onclick: reload(async () => {
      if (!confirm(`Unpair from ${f.name}? Neither of you will see the other's scores anymore.`)) return;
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

function spendingSection(c) {
  const sum = (from) => c.days.filter((d) => d.day >= from).reduce((s, d) => s + d.spent, 0);
  const today = c.days.find((d) => d.day === c.today);
  const parts = [el("h3", {}, "Your spending")];
  if (!c.start) {
    parts.push(el("p", { class: "muted small" }, c.accounts.some((a) => a.counts)
      ? "No transactions yet. They arrive with the next sync."
      : "Choose the accounts that count below."));
  } else {
    const stat = (label, cents, note) => el("div", { class: "score" }, el("span", { class: "muted small" }, label), el("b", {}, fmt(cents)), note ? el("small", { class: "muted" }, note) : null);
    parts.push(el("div", { class: "scores" },
      stat("Today", today?.spent || 0, today?.pct != null ? `${today.pct}% of usual` : null),
      stat("Last 7 days", sum(addDays(c.today, -6))), stat("Last 30 days", sum(addDays(c.today, -29)))),
      el("p", { class: "muted small" }, `Counting since ${showDay(c.start)}: money out of the accounts below, minus refunds. Transfers between your own accounts and deposits don't count.`));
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
  return el("div", { class: "section" }, ...parts);
}

function renderChallenge() {
  const c = challenge;
  // Keep open sections open across a reload.
  const open = new Set([...$("challenge").querySelectorAll("details[open]")].map((d) => d.querySelector("summary")?.textContent));
  $("challenge").replaceChildren(
    identitySection(c),
    ...c.friends.map((f) => friendCard(f, c)),
    pairingSection(c),
    spendingSection(c));
  for (const d of $("challenge").querySelectorAll("details")) if (open.has(d.querySelector("summary")?.textContent)) d.open = true;
}

// Load when the tab is shown, and again after signing in while it's open.
new MutationObserver(() => { if (!$("panel-challenge").hidden) loadChallenge(); })
  .observe($("panel-challenge"), { attributes: true, attributeFilter: ["hidden"] });
document.addEventListener("nw:loaded", () => { if (!$("panel-challenge").hidden) loadChallenge(); });
