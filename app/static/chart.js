// Dependency-free SVG charts. All labels are inserted with textContent.
import { h, svg, money, compactMoney, shortDate, longDate } from "./ui.js";

function niceStep(range, target) {
  const raw = range / Math.max(1, target);
  const pow = 10 ** Math.floor(Math.log10(raw));
  const f = raw / pow;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * pow;
}

function yScaleTicks(min, max, count = 4) {
  if (min === max) {
    const pad = Math.max(1, Math.abs(min) * 0.05);
    min -= pad;
    max += pad;
  }
  const step = niceStep(max - min, count);
  const lo = Math.floor(min / step) * step;
  const hi = Math.ceil(max / step) * step;
  const ticks = [];
  for (let v = lo; v <= hi + step / 2; v += step) ticks.push(Math.round(v * 100) / 100);
  return { lo, hi, ticks };
}

/**
 * Net worth over time: one series, so no legend. 2px line, 10% area wash,
 * end dot + end label, crosshair tooltip (pointer and arrow keys).
 * points: [{date: "YYYY-MM-DD", net_worth, assets, liabilities}]
 */
export function lineChart(container, points, currency) {
  container.replaceChildren();
  container.classList.add("chart");
  if (!points.length) {
    container.append(h("div", { class: "empty" }, "No history yet."));
    return;
  }
  const width = Math.max(260, container.clientWidth || 640);
  const height = 260;
  const m = { top: 16, right: 72, bottom: 28, left: 64 };
  const pw = width - m.left - m.right;
  const ph = height - m.top - m.bottom;

  const values = points.map((p) => p.net_worth);
  const { lo, hi, ticks } = yScaleTicks(Math.min(...values), Math.max(...values));
  const x = (i) => m.left + (points.length === 1 ? pw / 2 : (i / (points.length - 1)) * pw);
  const y = (v) => m.top + ph - ((v - lo) / (hi - lo)) * ph;

  const root = svg("svg", { viewBox: `0 0 ${width} ${height}`, height, role: "img",
    "aria-label": `Net worth from ${longDate(points[0].date)} to ${longDate(points.at(-1).date)}` });

  for (const t of ticks) {
    root.append(svg("line", { class: "gridline", x1: m.left, x2: m.left + pw, y1: y(t), y2: y(t) }));
    root.append(svg("text", { class: "tick", x: m.left - 8, y: y(t) + 4, "text-anchor": "end" }, compactMoney(t, currency)));
  }
  root.append(svg("line", { class: "baseline", x1: m.left, x2: m.left + pw, y1: m.top + ph, y2: m.top + ph }));

  const xTickCount = Math.min(points.length, Math.max(2, Math.floor(pw / 110)));
  for (let k = 0; k < xTickCount; k++) {
    const i = Math.round((k / Math.max(1, xTickCount - 1)) * (points.length - 1));
    const anchor = k === 0 ? "start" : k === xTickCount - 1 ? "end" : "middle";
    root.append(svg("text", { class: "tick", x: x(i), y: height - 8, "text-anchor": anchor }, shortDate(points[i].date)));
  }

  const path = points.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.net_worth).toFixed(1)}`).join("");
  root.append(svg("path", { class: "area", d: `${path}L${x(points.length - 1)},${m.top + ph}L${x(0)},${m.top + ph}Z` }));
  root.append(svg("path", { class: "line", d: path }));

  const last = points.length - 1;
  root.append(svg("circle", { class: "dot", cx: x(last), cy: y(values[last]), r: 4 }));
  root.append(svg("text", { class: "end-label", x: x(last) + 8, y: y(values[last]) + 4 }, compactMoney(values[last], currency)));

  // Hover layer: crosshair snaps to the nearest day.
  const cross = svg("line", { class: "crosshair", y1: m.top, y2: m.top + ph, visibility: "hidden" });
  const hoverDot = svg("circle", { class: "dot", r: 4, visibility: "hidden" });
  const hit = svg("rect", { class: "plot-hit", x: m.left, y: m.top, width: pw, height: ph, tabindex: 0,
    "aria-label": "Net worth chart. Use left and right arrow keys to read values." });
  root.append(cross, hoverDot, hit);
  const tip = h("div", { class: "tooltip", hidden: true });
  container.append(root, tip);

  let current = last;
  const show = (i) => {
    current = Math.max(0, Math.min(last, i));
    const p = points[current];
    const cx = x(current), cy = y(p.net_worth);
    cross.setAttribute("x1", cx); cross.setAttribute("x2", cx); cross.setAttribute("visibility", "visible");
    hoverDot.setAttribute("cx", cx); hoverDot.setAttribute("cy", cy); hoverDot.setAttribute("visibility", "visible");
    tip.replaceChildren(
      h("div", { class: "tt-value" }, money(p.net_worth, currency)),
      h("div", { class: "tt-row" }, h("span", { class: "linekey", style: { background: "var(--series-asset)" } }), longDate(p.date)),
      h("div", { class: "tt-row small" }, `Assets ${money(p.assets, currency)} · Liabilities ${money(p.liabilities, currency)}`),
    );
    tip.hidden = false;
    const scale = container.clientWidth / width;
    tip.style.left = `${Math.min(Math.max(cx * scale, 90), container.clientWidth - 90)}px`;
    tip.style.top = `${cy * scale}px`;
  };
  const hide = () => {
    cross.setAttribute("visibility", "hidden");
    hoverDot.setAttribute("visibility", "hidden");
    tip.hidden = true;
  };
  hit.addEventListener("pointermove", (e) => {
    const rect = root.getBoundingClientRect();
    const px = ((e.clientX - rect.left) / rect.width) * width;
    show(Math.round(((px - m.left) / pw) * last));
  });
  hit.addEventListener("pointerleave", hide);
  hit.addEventListener("focus", () => show(current));
  hit.addEventListener("blur", hide);
  hit.addEventListener("keydown", (e) => {
    const step = { ArrowLeft: -1, ArrowRight: 1, Home: -Infinity, End: Infinity }[e.key];
    if (step === undefined) return;
    e.preventDefault();
    show(Number.isFinite(step) ? current + step : step < 0 ? 0 : last);
  });
}

/** Signed breakdown by account type: assets (blue) and liabilities (orange), one shared scale, value at the tip. */
export function breakdownBars(container, byType, typeLabel, currency) {
  container.replaceChildren();
  const entries = Object.entries(byType).filter(([, v]) => v !== 0);
  if (!entries.length) {
    container.append(h("div", { class: "empty" }, "No balances yet."));
    return;
  }
  const assets = entries.filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  const debts = entries.filter(([, v]) => v < 0).sort((a, b) => a[1] - b[1]);
  const max = Math.max(...entries.map(([, v]) => Math.abs(v)));
  const grid = h("div", { class: "bars" });
  const section = (title, rows, kind) => {
    if (!rows.length) return;
    grid.append(h("div", { class: "section" }, h("span", { class: `key ${kind}` }), title));
    for (const [type, v] of rows) {
      const pct = (Math.abs(v) / max) * 100;
      grid.append(
        h("div", { class: "bar-label" }, typeLabel(type)),
        h("div", { class: "bar-track" },
          h("div", { class: `bar ${kind}`, style: { width: `${pct}%` },
            title: `${typeLabel(type)}: ${money(Math.abs(v), currency)}` }),
          h("span", { class: "bar-value" }, money(Math.abs(v), currency))),
      );
    }
  };
  section("Assets", assets, "asset");
  section("Liabilities", debts, "liability");
  container.append(grid);
}

/** Table view of the history: the accessible, hover-free way to read every value. */
export function historyTable(points, currency) {
  const rows = [...points].reverse();
  return h("table", {},
    h("thead", {}, h("tr", {}, h("th", {}, "Date"), h("th", { class: "num" }, "Net worth"),
      h("th", { class: "num" }, "Assets"), h("th", { class: "num" }, "Liabilities"))),
    h("tbody", {}, ...rows.map((p) => h("tr", {},
      h("td", {}, longDate(p.date)),
      h("td", { class: "num" }, money(p.net_worth, currency)),
      h("td", { class: "num" }, money(p.assets, currency)),
      h("td", { class: "num" }, money(p.liabilities, currency))))));
}
