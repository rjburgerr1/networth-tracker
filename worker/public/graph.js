// The large graph, opened from the small ones and the total. Uses helpers from admin.js, which loads first.
import {
  addMonths, dayReached, daysBetween, monthlyNeeded, projectDebt, projectTrend, shiftDay, TREND_MIN_POINTS,
} from "/projection.js";

// `all` is the item's whole history, `points` the part in the chosen range, and `ahead` the projection after
// it. `shown` is both together, and `selected` is a place in it. `changed` is the projection with a what-if.
const graph = { item: null, all: [], points: [], ahead: [], changed: [], shown: [], selected: 0, place: null };
const CLEARED = { all: [], points: [], ahead: [], changed: [], shown: [], selected: 0 };
const DAY_MS = 86400000;

function svgEl(tag, attrs = {}, ...kids) {
  const e = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  e.append(...kids);
  return e;
}

// The chosen range is remembered on this device: a name from PRESETS, or "from..to" as days, where an
// empty side means as far as the history goes.
const RANGE_KEY = "nw.graphRange";
const PRESETS = {
  "1M": (today) => addMonths(today, -1),
  "3M": (today) => addMonths(today, -3),
  "6M": (today) => addMonths(today, -6),
  YTD: (today) => today.slice(0, 4) + "-01-01",
  "1Y": (today) => addMonths(today, -12),
  All: () => "",
};

/** The first and last day of a range, or null if the history doesn't go back that far. */
function rangeDays(range) {
  const first = graph.all[0].day, today = graph.all[graph.all.length - 1].day;
  if (range.includes("..")) {
    const [from, to] = range.split("..");
    return [from || first, to || today];
  }
  const from = PRESETS[range]?.(today);
  if (from === undefined || (from && from < first)) return null;
  return [from || first, today];
}

const pointsIn = ([from, to]) => graph.all.filter((p) => p.day >= from && p.day <= to);

/** Shows the remembered range, or everything if this item has no balances in it. */
function showSavedRange() {
  const saved = localStorage.getItem(RANGE_KEY) || "All";
  const days = rangeDays(saved);
  showRange(days && pointsIn(days).length ? saved : "All");
}

function showRange(range) {
  const [from, to] = rangeDays(range);
  graph.points = pointsIn([from, to]);

  $("graph-presets").replaceChildren(...Object.keys(PRESETS).map((name) => {
    const b = el("button", { type: "button", "aria-pressed": String(name === range), onclick: () => chooseRange(name) }, name);
    if (!rangeDays(name)) { b.disabled = true; b.title = "Not enough history yet"; }
    return b;
  }));
  $("graph-from").value = from;
  $("graph-to").value = to;

  const n = graph.points.length;
  $("graph-note").textContent = from > to ? "The From date is after the To date."
    : !n ? "No balances were saved between these dates."
    : n > 1 ? ""
    : graph.all.length < 2 ? "Only today is saved so far. The line starts once there is a second day."
    : "Only one balance was saved between these dates.";
  $("graph-plot").hidden = $("graph-table").hidden = !n;
  if (!n) $("graph-value").textContent = $("graph-day").textContent = "";
  showStats();
  showDays();
  showAhead();
}

// How many months to project is remembered too.
const AHEAD_KEY = "nw.graphAhead";
function savedAhead() {
  const saved = localStorage.getItem(AHEAD_KEY);
  return [...$("graph-ahead").options].some((o) => o.value === saved) ? saved : "0";
}
$("graph-ahead").addEventListener("change", () => {
  localStorage.setItem(AHEAD_KEY, $("graph-ahead").value);
  showAhead();
});

const NO_CHANGE = { monthly: 0, once: 0 };
const signedShow = (cents) => (cents > 0 ? "+" : "") + graph.item.show(Math.round(cents) || 0);

/** Works out the projections, says what they mean and draws the graph. */
function showAhead() {
  const { all, points } = graph;
  const today = all[all.length - 1];
  const change = readChange();
  if (change.any && $("graph-ahead").value === "0") $("graph-ahead").value = "12"; // so there is something to see
  const months = Number($("graph-ahead").value);
  const endsToday = points[points.length - 1] === today;

  const now = project(months || 12);
  const changed = change.any && now.points.length ? project(months || 12, change) : null;
  const placed = (list) => (months && endsToday ? list.map((p) => ({ ...p, t: Date.parse(p.day), ahead: true })) : []);
  graph.ahead = placed(now.points);
  graph.changed = changed ? placed(changed.points) : [];
  graph.shown = [...points, ...graph.ahead];
  graph.selected = points.length - 1;

  $("graph-legend").hidden = !graph.changed.length;
  $("graph-ahead-note").textContent = !months || !points.length ? ""
    : endsToday ? now.note : "Projections start today, so they need a range that ends today.";
  $("graph-goal-note").textContent = goalNote(now.monthly);
  $("try-note").textContent = change.error || (changed ? changeNote(now, changed, change) : change.any ? now.note : "");
  drawGraph();
}

/** The balances over the next `months`, and what they mean in words. */
function project(months, change = NO_CHANGE) {
  const { all, item } = graph;
  const today = all[all.length - 1];

  if (item.debt) {
    const owed = item.sign * today.v;
    if (owed <= 0) return { points: [], note: "This is paid off, so there is nothing to project." };
    const plan = projectDebt(owed, item.debt, today.day, months, change);
    const { payoff, interest, grows } = plan;
    const { payment_cents: payment, rate } = item.debt;
    const note = !payment ? (grows ? "No automatic payment is set, so interest keeps adding up." : "No automatic payment is set, so this stays flat.")
      : payoff ? `Paid off around ${showDay(payoff)} with the current payments${interest ? `, after about ${fmt(interest)} in interest` : ""}.`
      : grows ? "The current payments don't cover the interest, so this won't be paid off."
      : "At the current payments this takes more than 100 years to pay off.";
    return {
      ...plan,
      points: plan.points.map((p) => ({ day: p.day, v: item.sign * p.v || 0 })),
      note: note + (rate == null ? " No interest is included. If this debt charges any, add the rate under Edit in the Debts tab." : ""),
    };
  }

  const trend = projectTrend(all, months, change.monthly);
  if (!trend.points.length) {
    return { points: [], note: `Projections need ${TREND_MIN_POINTS} days of balances saved in the last 3 months. There ${trend.saved === 1 ? "is" : "are"} ${trend.saved} so far.` };
  }
  return {
    ...trend,
    note: `An estimate that continues the trend of the last ${trend.days} days (${signedShow(trend.monthly)} a month). `
      + "The shaded area is the likely range, based on how much the balance has been moving.",
  };
}

/** Where the goal stands. `monthly` is the current trend, or undefined without enough history. */
function goalNote(monthly) {
  const { all, item } = graph;
  if (!item.goal) return "";
  const { target_cents: target, day } = item.goal;
  const today = all[all.length - 1], remaining = target - today.v;
  const goal = `Goal: ${item.show(target)}${day ? ` by ${showDay(day)}` : ""}. `;
  if (remaining <= 0) return goal + "You're there.";

  const trending = monthly !== undefined, reached = trending && dayReached(remaining, monthly, today.day);
  const when = reached ? `At the current trend you'd reach it around ${showDay(reached)}. `
    : trending ? "The current trend doesn't get there. " : "";
  if (!day) return goal + (when || `${item.show(remaining)} to go. Saying when needs ${TREND_MIN_POINTS} days of saved balances.`);
  if (day <= today.day) return goal + when + "That date has passed.";
  const needed = monthlyNeeded(remaining, today.day, day);
  if (!trending) return goal + `Getting there on time takes about ${signedShow(needed)} a month.`;
  return goal + when + (reached && reached <= day ? "That's on time." : `Getting there on time takes about ${item.show(Math.round(needed - monthly))} more a month.`);
}

/** What the change being tried would do, compared with how things are now. */
function changeNote(now, changed, change) {
  const { all, item } = graph;
  const today = all[all.length - 1].day;
  if (!item.debt) {
    const last = (plan) => item.show(plan.points[plan.points.length - 1].v);
    const remaining = item.goal ? item.goal.target_cents - all[all.length - 1].v : 0;
    const reached = remaining > 0 && dayReached(remaining, changed.monthly, today);
    return `With ${signedShow(change.monthly)} a month: about ${last(changed)} by ${showDay(changed.points[changed.points.length - 1].day)}, instead of ${last(now)}.`
      + (reached ? ` You'd reach your goal around ${showDay(reached)}.` : remaining > 0 ? " You wouldn't reach your goal." : "");
  }
  if (!changed.payoff) {
    return changed.grows ? "That still doesn't cover the interest, so it wouldn't be paid off." : "That would still take more than 100 years to pay off.";
  }
  const when = changed.payoff === today ? "That pays it off now" : `Paid off around ${showDay(changed.payoff)}`;
  if (!now.payoff) return `${when}. Without the change it isn't.`;
  const saved = now.interest - changed.interest;
  return when + (changed.payoff < now.payoff ? `, ${duration(changed.payoff, now.payoff)} sooner` : ", the same day as now")
    + (saved > 0 ? `, saving about ${fmt(saved)} in interest.` : ".");
}

function duration(from, to) {
  const count = (n, unit) => `${n} ${unit}${n === 1 ? "" : "s"}`;
  const days = daysBetween(from, to), months = Math.round(days / 30.44);
  if (days < 60) return count(days, "day");
  return [months >= 12 && count(Math.floor(months / 12), "year"), months % 12 && count(months % 12, "month")].filter(Boolean).join(" ");
}

/** The change typed in under what-ifs, in cents. */
function readChange() {
  const read = (id) => {
    const text = $(id).value.replace(/[$,\s]/g, "");
    return text === "" || text === "-" ? 0 : Math.round(Number(text) * 100);
  };
  const monthly = read("try-monthly"), once = graph.item.debt ? read("try-once") : 0;
  const wrong = (n) => !Number.isFinite(n) || Math.abs(n) > 1e14 || (graph.item.debt && n < 0);
  if (wrong(monthly) || wrong(once)) {
    return { ...NO_CHANGE, any: false, error: graph.item.debt ? "Enter a positive amount, like 200." : "Enter an amount, like 200 or -50." };
  }
  return { monthly, once, any: !!(monthly || once) };
}
for (const id of ["try-monthly", "try-once"]) $(id).addEventListener("input", () => { if (graph.all.length) showAhead(); });

/** Empties the what-ifs and fills in the goal of the item being opened. */
function showPlan() {
  const { item } = graph;
  $("goal-form").hidden = !!item.debt;
  $("try-once-field").hidden = !item.debt;
  $("try-monthly-label").textContent = item.debt ? "What if you paid extra each month?" : "What if it changed by this much more each month?";
  $("try-monthly").value = $("try-once").value = "";
  showGoal();
}

function showGoal() {
  const { goal } = graph.item;
  $("goal-amount").value = goal ? (goal.target_cents / 100).toFixed(2) : "";
  $("goal-day").value = goal?.day || "";
  $("goal-day").min = shiftDay(graph.all[graph.all.length - 1].day, 1);
  $("goal-remove").hidden = !goal;
  $("goal-error").textContent = "";
}

async function saveGoal(method, body) {
  const { item } = graph;
  if (!item) return;
  $("goal-error").textContent = "";
  try {
    const { goal } = await call(method, item.path.replace("/api/history", "/api/goals"), body);
    if (graph.item !== item) return;
    item.goal = goal || null;
    showGoal();
    showAhead();
  } catch (e) {
    if (graph.item === item) showError(e, $("goal-error"));
  }
}
$("goal-form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  saveGoal("PUT", { amount: $("goal-amount").value, day: $("goal-day").value });
});
$("goal-remove").addEventListener("click", () => saveGoal("DELETE"));

function showError(e, place) {
  if ($("app").hidden) { $("graph").close(); $("password").focus(); } // signed out
  else place.textContent = e.message;
}

function chooseRange(range) {
  const focused = $("graph-presets").contains(document.activeElement);
  localStorage.setItem(RANGE_KEY, range);
  showRange(range);
  if (focused) $("graph-presets").querySelector('[aria-pressed="true"]')?.focus(); // the buttons were replaced
}

function chooseDates() {
  const first = graph.all[0].day, today = graph.all[graph.all.length - 1].day;
  // The ends of the history are left open, so the range keeps up with new days and suits other items.
  const from = $("graph-from").value, to = $("graph-to").value;
  const range = (from > first ? from : "") + ".." + (to < today ? to : "");
  chooseRange(range === ".." ? "All" : range);
}
$("graph-from").addEventListener("change", chooseDates);
$("graph-to").addEventListener("change", chooseDates);

/** The change, high, low and average over the range. */
function showStats() {
  const { points, item } = graph;
  if (points.length < 2) { $("graph-stats").replaceChildren(); return; }
  const start = points[0], change = points[points.length - 1].v - start.v;
  const high = points.reduce((a, b) => (b.v > a.v ? b : a)), low = points.reduce((a, b) => (b.v < a.v ? b : a));
  const average = Math.round(points.reduce((s, p) => s + p.v, 0) / points.length) || 0;
  // A percentage of zero or of a negative amount would mislead.
  const percent = start.v > 0
    ? (change / start.v).toLocaleString(undefined, { style: "percent", maximumFractionDigits: 1, signDisplay: "exceptZero" }) : "";
  const stat = (label, value, detail, color = "") => el("div", {}, el("dt", {}, label),
    el("dd", { class: color }, value, detail ? el("small", {}, detail) : null));
  $("graph-stats").replaceChildren(
    stat("Change", (change > 0 ? "+" : "") + item.show(change), percent, change ? cls(item.good * change) : ""),
    stat("High", item.show(high.v), showDay(high.day)),
    stat("Low", item.show(low.v), showDay(low.day)),
    stat("Average", item.show(average), "of saved days"));
}

/** `sign`, `show` and `good` mean the same as for sparkline() in admin.js. */
async function openGraph({ name, path, sign = 1, show = fmt, good = 1 }) {
  const item = { path, sign, show, good, debt: null, goal: null };
  Object.assign(graph, CLEARED, { item });
  $("graph-name").textContent = name;
  $("graph-value").textContent = $("graph-day").textContent = "";
  $("graph-note").textContent = "Loading…";
  $("graph-ahead-note").textContent = $("graph-goal-note").textContent = "";
  $("graph-legend").hidden = $("graph-plan").hidden = true;
  $("graph-plot").replaceChildren();
  $("graph-stats").replaceChildren();
  $("graph-range").hidden = $("graph-ahead-label").hidden = $("graph-plot").hidden = $("graph-table").hidden = true;
  $("graph-table").open = false;
  $("graph").showModal();
  try {
    const { points, debt, goal } = await call("GET", path);
    if (graph.item !== item) return; // closed, or another graph was opened meanwhile
    Object.assign(item, { debt, goal });
    graph.all = points.map(([day, cents]) => ({ day, t: Date.parse(day), v: sign * cents || 0 }));
  } catch (e) {
    if (graph.item !== item) return;
    $("graph-note").textContent = "";
    showError(e, $("graph-note"));
    return;
  }
  for (const id of ["graph-from", "graph-to"]) {
    $(id).min = graph.all[0].day;
    $(id).max = graph.all[graph.all.length - 1].day;
  }
  $("graph-range").hidden = graph.all.length < 2;
  $("graph-ahead-label").hidden = $("graph-plan").hidden = false;
  $("graph-ahead").value = savedAhead(); // a what-if may have turned it on for another item
  showPlan();
  showSavedRange();
}
window.openGraph = openGraph; // for admin.js

/** Round amounts covering min to max, about `count` of them. */
function amountTicks(min, max, count) {
  const rough = Math.max((max - min) / count, 1);
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 5, 10].map((n) => n * power).find((s) => s >= rough);
  const ticks = [];
  for (let i = Math.floor(min / step); i <= Math.ceil(max / step); i++) ticks.push(i * step);
  return { step, ticks };
}

/** Whole days for a short span and first-of-the-month dates for a long one, at most about `count`. */
function dayTicks(start, end, count) {
  const days = (end - start) / DAY_MS;
  const label = (options) => {
    const f = new Intl.DateTimeFormat(undefined, { timeZone: "UTC", ...options });
    return (t) => [t, f.format(t)];
  };
  const ticks = [];
  if (days <= 62) {
    const step = [1, 2, 3, 7, 14, 31, 62].find((s) => days / s <= count) || 62;
    for (let t = end; t >= start; t -= step * DAY_MS) ticks.push(t);
    return ticks.map(label({ month: "short", day: "numeric" }));
  }
  const months = days / 30.44;
  const step = [1, 2, 3, 6, 12, 24, 60, 120].find((s) => months / s <= count) || 240;
  const first = new Date(start);
  const from = first.getUTCFullYear() * 12 + first.getUTCMonth();
  for (let m = Math.ceil(from / step) * step; ; m += step) {
    const t = Date.UTC(Math.floor(m / 12), m % 12);
    if (t > end) break;
    if (t >= start) ticks.push(t);
  }
  return ticks.map(label({ month: "short", year: "numeric" }));
}

function drawGraph() {
  const { points, ahead, changed, shown, item } = graph;
  const width = $("graph-plot").clientWidth, height = $("graph-plot").clientHeight;
  if (!points.length || !width || !height) return;

  const drawn = [...shown, ...changed.map((p) => ({ v: p.v }))];
  let min = Math.min(...drawn.map((p) => p.low ?? p.v)), max = Math.max(...drawn.map((p) => p.high ?? p.v));
  // A goal far off the graph would flatten the line, so it only gets a label at the edge.
  const target = item.goal?.target_cents;
  if (target !== undefined) {
    const room = 4 * Math.max(max - min, Math.abs(max) / 4, Math.abs(min) / 4);
    if (Math.max(max, target) - Math.min(min, target) <= room) { min = Math.min(min, target); max = Math.max(max, target); }
  }
  if (min === max) { const room = Math.max(Math.abs(min) * 0.05, 100); min -= room; max += room; }
  const { step, ticks } = amountTicks(min, max, Math.max(2, Math.round(height / 80)));
  const low = ticks[0], high = ticks[ticks.length - 1];
  const digits = step % 100 ? 2 : 0;
  const axis = new Intl.NumberFormat("en-US", {
    ...(item.show === fmt ? { style: "currency", currency: "USD" } : {}), minimumFractionDigits: digits, maximumFractionDigits: digits,
  });
  const labels = ticks.map((v) => axis.format(v / 100));

  const left = Math.max(...labels.map((l) => l.length)) * 7.5 + 10, right = width - 10, top = 10, bottom = height - 26;
  const start = shown[0].t, end = shown[shown.length - 1].t;
  // Placed by date, so missed days leave the right gap.
  const x = (t) => (end > start ? left + ((t - start) / (end - start)) * (right - left) : (left + right) / 2);
  const y = (v) => bottom - ((v - low) / (high - low)) * (bottom - top);
  graph.place = { x, y, top, bottom };

  // Both parts are colored by their own change, so a good past with a worrying trend shows as both.
  const color = (list) => { const moved = list[list.length - 1].v - list[0].v; return moved ? cls(item.good * moved) : ""; };
  const line = (list, name) => svgEl("polyline", { class: `line ${name} ${color(list)}`, points: path(list.map((p) => [p.t, p.v])) });
  const path = (list) => list.map(([t, v]) => x(t).toFixed(1) + "," + y(v).toFixed(1)).join(" ");
  const today = points[points.length - 1], future = [today, ...ahead];
  const goalMarks = () => {
    if (target === undefined) return [];
    const inside = target >= low && target <= high, at = inside ? y(target) : target > high ? top : bottom;
    const text = svgEl("text", { class: "goal-text", x: left + 6, y: at - top < 20 ? at + 16 : at - 6 }, `Goal ${item.show(target)}${inside ? "" : target > high ? " ↑" : " ↓"}`);
    const due = item.goal.day ? Date.parse(item.goal.day) : NaN;
    return [
      ...(inside ? [svgEl("line", { class: "goal", x1: left, x2: right, y1: at, y2: at })] : []),
      ...(inside && due >= start && due <= end ? [svgEl("circle", { class: "goal-dot", cx: x(due), cy: at, r: 4 })] : []),
      text,
    ];
  };
  graph.colors = [color(points), color(future)];
  $("graph-plot").replaceChildren(svgEl("svg", { width, height, "aria-hidden": "true" },
    ...ticks.flatMap((v, i) => [
      svgEl("line", { class: v === 0 ? "zero" : "grid", x1: left, x2: right, y1: y(v), y2: y(v) }),
      svgEl("text", { x: left - 8, y: y(v) + 4, "text-anchor": "end" }, labels[i]),
    ]),
    ...dayTicks(start, end, Math.max(2, Math.floor((right - left) / 90))).map(([t, text]) =>
      svgEl("text", { x: x(t), y: height - 6, "text-anchor": end === start ? "middle" : x(t) > right - 32 ? "end" : x(t) < left + 32 ? "start" : "middle" }, text)),
    ...(ahead.length ? [
      svgEl("line", { class: "grid", x1: x(today.t), x2: x(today.t), y1: top, y2: bottom }),
      ...(ahead[0].low === undefined ? [] : [svgEl("polygon", { class: "band", points: path([
        ...future.map((p) => [p.t, p.high ?? p.v]), ...future.toReversed().map((p) => [p.t, p.low ?? p.v])]) })]),
      line(future, "ahead"),
    ] : []),
    ...(changed.length ? [svgEl("polyline", { class: "line changed", points: path([today, ...changed].map((p) => [p.t, p.v])) })] : []),
    line(points, ""),
    ...goalMarks(),
    svgEl("line", { class: "cursor", y1: top, y2: bottom }),
    svgEl("circle", { class: "dot", r: 5 })));
  selectPoint(graph.selected);
}

/** The value at a time between two of the days in `list`. */
function valueAt(list, t) {
  const i = list.findIndex((p) => p.t >= t);
  if (i === 0) return list[0].t === t ? list[0].v : graph.points[graph.points.length - 1].v;
  if (i < 0) return list[list.length - 1].v;
  const a = list[i - 1], b = list[i];
  return Math.round(a.v + ((t - a.t) / (b.t - a.t)) * (b.v - a.v)) || 0;
}

/** Shows one day's balance, with its change since the start of the graph or, for a projected day, its range. */
function selectPoint(i) {
  const { points, shown, item, place } = graph;
  graph.selected = i = Math.max(0, Math.min(shown.length - 1, i));
  const p = shown[i], change = p.v - points[0].v;
  const value = (p.ahead ? "≈ " : "") + item.show(p.v);
  $("graph-value").textContent = value;
  $("graph-day").textContent = p.ahead
    ? `Projected for ${showDay(p.day)}`
      + (graph.changed.length ? ` · ≈ ${item.show(valueAt(graph.changed, p.t))} with your change`
        : p.low === undefined ? "" : ` · likely ${item.show(p.low)} to ${item.show(p.high)}`)
    : showDay(p.day) + (i ? ` · ${change > 0 ? "+" : ""}${item.show(change)} since ${showDay(points[0].day)}` : "");

  const plot = $("graph-plot");
  const cursor = plot.querySelector(".cursor"), dot = plot.querySelector(".dot");
  cursor.setAttribute("x1", place.x(p.t)); cursor.setAttribute("x2", place.x(p.t));
  dot.setAttribute("class", "dot " + graph.colors[p.ahead ? 1 : 0]);
  dot.setAttribute("cx", place.x(p.t)); dot.setAttribute("cy", place.y(p.v));
  plot.setAttribute("aria-valuemin", 0);
  plot.setAttribute("aria-valuemax", shown.length - 1);
  plot.setAttribute("aria-valuenow", i);
  plot.setAttribute("aria-valuetext", `${p.ahead ? "Projected for " : ""}${showDay(p.day)}: ${value}`);
}

function selectAt(ev) {
  const { shown, place } = graph;
  if (!shown.length) return;
  const at = ev.clientX - $("graph-plot").getBoundingClientRect().left;
  let best = 0;
  shown.forEach((p, i) => { if (Math.abs(place.x(p.t) - at) < Math.abs(place.x(shown[best].t) - at)) best = i; });
  selectPoint(best);
}

$("graph-plot").addEventListener("pointerdown", selectAt);
$("graph-plot").addEventListener("pointermove", selectAt);
// Moving a mouse away goes back to the last saved day; a finger lifting leaves its day showing.
$("graph-plot").addEventListener("pointerleave", (ev) => {
  if (ev.pointerType === "mouse" && graph.points.length) selectPoint(graph.points.length - 1);
});
$("graph-plot").addEventListener("keydown", (ev) => {
  const last = graph.shown.length - 1, i = graph.selected;
  const to = { ArrowLeft: i - 1, ArrowDown: i - 1, ArrowRight: i + 1, ArrowUp: i + 1, PageDown: i - 30, PageUp: i + 30, Home: 0, End: last }[ev.key];
  if (to === undefined || last < 0) return;
  ev.preventDefault();
  selectPoint(to);
});

function showDays() {
  $("graph-days").replaceChildren(...($("graph-table").open ? graph.points.toReversed() : []).map((p) =>
    el("li", {}, el("span", { class: "name" }, showDay(p.day)), el("span", { class: "amt" }, graph.item.show(p.v)))));
}
$("graph-table").addEventListener("toggle", showDays);

$("graph-close").addEventListener("click", () => $("graph").close());
$("graph").addEventListener("close", () => {
  if ($("graph").open) return; // this event comes late, so another graph may be open by now
  Object.assign(graph, CLEARED, { item: null });
});
// A press that starts and ends outside closes it; dragging out of the graph doesn't.
let pressedOutside = false;
$("graph").addEventListener("pointerdown", (ev) => { pressedOutside = ev.target === $("graph"); });
$("graph").addEventListener("click", (ev) => { if (pressedOutside && ev.target === $("graph")) $("graph").close(); });

new ResizeObserver(drawGraph).observe($("graph-plot"));
