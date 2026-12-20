"use strict";

// The large graph, opened from the small ones and the total. Uses helpers from admin.js, which loads first.

const graph = { item: null, points: [], selected: 0, place: null };
const DAY_MS = 86400000;

function svgEl(tag, attrs = {}, ...kids) {
  const e = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  e.append(...kids);
  return e;
}

/** `sign`, `show` and `good` mean the same as for sparkline() in admin.js. */
async function openGraph({ name, path, sign = 1, show = fmt, good = 1 }) {
  const item = { sign, show, good };
  Object.assign(graph, { item, points: [], selected: 0 });
  $("graph-name").textContent = name;
  $("graph-value").textContent = $("graph-day").textContent = "";
  $("graph-note").textContent = "Loading…";
  $("graph-plot").replaceChildren();
  $("graph-plot").hidden = $("graph-table").hidden = true;
  $("graph-table").open = false;
  $("graph").showModal();
  try {
    const { points } = await call("GET", path);
    if (graph.item !== item) return; // closed, or another graph was opened meanwhile
    graph.points = points.map(([day, cents]) => ({ day, t: Date.parse(day), v: sign * cents || 0 }));
  } catch (e) {
    if (graph.item !== item) return;
    if ($("app").hidden) { $("graph").close(); $("password").focus(); } // signed out
    else $("graph-note").textContent = e.message;
    return;
  }
  $("graph-note").textContent = graph.points.length < 2 ? "Only today is saved so far. The line starts once there is a second day." : "";
  $("graph-plot").hidden = $("graph-table").hidden = false;
  graph.selected = graph.points.length - 1;
  drawGraph();
}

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
  const { points, item } = graph;
  const width = $("graph-plot").clientWidth, height = $("graph-plot").clientHeight;
  if (!points.length || !width || !height) return;

  let min = Math.min(...points.map((p) => p.v)), max = Math.max(...points.map((p) => p.v));
  if (min === max) { const room = Math.max(Math.abs(min) * 0.05, 100); min -= room; max += room; }
  const { step, ticks } = amountTicks(min, max, Math.max(2, Math.round(height / 80)));
  const low = ticks[0], high = ticks[ticks.length - 1];
  const digits = step % 100 ? 2 : 0;
  const axis = new Intl.NumberFormat("en-US", {
    ...(item.show === fmt ? { style: "currency", currency: "USD" } : {}), minimumFractionDigits: digits, maximumFractionDigits: digits,
  });
  const labels = ticks.map((v) => axis.format(v / 100));

  const left = Math.max(...labels.map((l) => l.length)) * 7.5 + 10, right = width - 10, top = 10, bottom = height - 26;
  const start = points[0].t, end = points[points.length - 1].t;
  // Placed by date, so missed days leave the right gap.
  const x = (t) => (end > start ? left + ((t - start) / (end - start)) * (right - left) : (left + right) / 2);
  const y = (v) => bottom - ((v - low) / (high - low)) * (bottom - top);
  graph.place = { x, y, top, bottom };

  const moved = points[points.length - 1].v - points[0].v;
  $("graph-plot").replaceChildren(svgEl("svg", { width, height, class: moved ? cls(item.good * moved) : "", "aria-hidden": "true" },
    ...ticks.flatMap((v, i) => [
      svgEl("line", { class: v === 0 ? "zero" : "grid", x1: left, x2: right, y1: y(v), y2: y(v) }),
      svgEl("text", { x: left - 8, y: y(v) + 4, "text-anchor": "end" }, labels[i]),
    ]),
    ...dayTicks(start, end, Math.max(2, Math.floor((right - left) / 90))).map(([t, text]) =>
      svgEl("text", { x: x(t), y: height - 6, "text-anchor": end === start ? "middle" : x(t) > right - 32 ? "end" : x(t) < left + 32 ? "start" : "middle" }, text)),
    svgEl("polyline", { class: "line", points: points.map((p) => x(p.t).toFixed(1) + "," + y(p.v).toFixed(1)).join(" ") }),
    svgEl("line", { class: "cursor", y1: top, y2: bottom }),
    svgEl("circle", { class: "dot", r: 5 })));
  selectPoint(graph.selected);
}

/** Shows one day's balance, and its change since the start of the graph. */
function selectPoint(i) {
  const { points, item, place } = graph;
  graph.selected = i = Math.max(0, Math.min(points.length - 1, i));
  const p = points[i], change = p.v - points[0].v;
  $("graph-value").textContent = item.show(p.v);
  $("graph-day").textContent = showDay(p.day)
    + (i ? ` · ${change > 0 ? "+" : ""}${item.show(change)} since ${showDay(points[0].day)}` : "");

  const plot = $("graph-plot");
  const cursor = plot.querySelector(".cursor"), dot = plot.querySelector(".dot");
  cursor.setAttribute("x1", place.x(p.t)); cursor.setAttribute("x2", place.x(p.t));
  dot.setAttribute("cx", place.x(p.t)); dot.setAttribute("cy", place.y(p.v));
  plot.setAttribute("aria-valuemin", 0);
  plot.setAttribute("aria-valuemax", points.length - 1);
  plot.setAttribute("aria-valuenow", i);
  plot.setAttribute("aria-valuetext", `${showDay(p.day)}: ${item.show(p.v)}`);
}

function selectAt(ev) {
  const { points, place } = graph;
  if (!points.length) return;
  const at = ev.clientX - $("graph-plot").getBoundingClientRect().left;
  let best = 0;
  points.forEach((p, i) => { if (Math.abs(place.x(p.t) - at) < Math.abs(place.x(points[best].t) - at)) best = i; });
  selectPoint(best);
}

$("graph-plot").addEventListener("pointerdown", selectAt);
$("graph-plot").addEventListener("pointermove", selectAt);
// Moving a mouse away goes back to today; a finger lifting leaves its day showing.
$("graph-plot").addEventListener("pointerleave", (ev) => {
  if (ev.pointerType === "mouse" && graph.points.length) selectPoint(graph.points.length - 1);
});
$("graph-plot").addEventListener("keydown", (ev) => {
  const last = graph.points.length - 1, i = graph.selected;
  const to = { ArrowLeft: i - 1, ArrowDown: i - 1, ArrowRight: i + 1, ArrowUp: i + 1, PageDown: i - 30, PageUp: i + 30, Home: 0, End: last }[ev.key];
  if (to === undefined || last < 0) return;
  ev.preventDefault();
  selectPoint(to);
});

$("graph-table").addEventListener("toggle", () => {
  $("graph-days").replaceChildren(...($("graph-table").open ? graph.points.toReversed() : []).map((p) =>
    el("li", {}, el("span", { class: "name" }, showDay(p.day)), el("span", { class: "amt" }, graph.item.show(p.v)))));
});

$("graph-close").addEventListener("click", () => $("graph").close());
$("graph").addEventListener("close", () => {
  if ($("graph").open) return; // this event comes late, so another graph may be open by now
  graph.item = null;
  graph.points = [];
});
// A press that starts and ends outside closes it; dragging out of the graph doesn't.
let pressedOutside = false;
$("graph").addEventListener("pointerdown", (ev) => { pressedOutside = ev.target === $("graph"); });
$("graph").addEventListener("click", (ev) => { if (pressedOutside && ev.target === $("graph")) $("graph").close(); });

new ResizeObserver(drawGraph).observe($("graph-plot"));
