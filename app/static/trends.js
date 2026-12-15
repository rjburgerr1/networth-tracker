// Gains and losses over time. Gain/loss colors are a status pair validated for
// color-blind separation (light #0aac23/#b42324, dark #3dbb50/#c62e2f, deutan
// ΔE >= 13). Every colored mark also carries its sign: position above/below the
// zero line, ▲/▼, and +/− in the label, so color is never the only cue.
import { h, svg, money, compactMoney, shortDate, longDate } from "./ui.js";

const sign = (v) => (v > 0.004 ? 1 : v < -0.004 ? -1 : 0);
export const trendClass = (v) => ["flat", "gain", "loss"][[0, 1, -1].indexOf(sign(v))];

/** "▲ +$1,234" / "▼ −$1,234" / "No change". */
export function signedMoney(v, currency) {
  const s = sign(v);
  if (!s) return "No change";
  return `${s > 0 ? "▲ +" : "▼ −"}${money(Math.abs(v), currency)}`;
}

/** A value whose color says whether it helped (gain) or hurt (loss) net worth. */
export function trendValue(effect, label, currency) {
  return h("span", { class: `trend ${trendClass(effect)}` }, label ?? signedMoney(effect, currency));
}

const firstDefined = (vals, from = 0) => {
  for (let i = from; i < vals.length; i++) if (vals[i] !== null && vals[i] !== undefined) return i;
  return -1;
};

/**
 * Net-worth effect of each account between two day indexes. An account that
 * first appears inside the window counts from its first balance, so adding an
 * account (or importing a loan) isn't mistaken for a gain or loss.
 */
export function effectBetween(account, i0, i1) {
  const v = account.values;
  const start = v[i0] ?? (firstDefined(v, i0) <= i1 ? v[firstDefined(v, i0)] : null);
  const end = v[i1];
  if (start === null || start === undefined || end === null || end === undefined) return 0;
  const d = end - start;
  return account.kind === "liability" ? -d : d;
}

/** Split day indexes into periods: weekly for ranges up to ~3 months, else monthly. */
export function periods(dates) {
  const out = [];
  if (dates.length < 2) return out;
  if (dates.length <= 100) {
    for (let end = dates.length - 1; end > 0; end -= 7) {
      const start = Math.max(0, end - 7);
      out.unshift({ start, end, label: `Week of ${shortDate(dates[start + (start ? 1 : 0)])}`, short: shortDate(dates[end]) });
    }
  } else {
    let prev = 0;
    for (let i = 1; i < dates.length; i++) {
      const last = i === dates.length - 1 || dates[i + 1].slice(0, 7) !== dates[i].slice(0, 7);
      if (last) {
        const d = new Date(`${dates[i]}T12:00:00`);
        out.push({ start: prev, end: i,
          label: d.toLocaleDateString(undefined, { month: "long", year: "numeric" }),
          short: d.toLocaleDateString(undefined, { month: "short", ...(dates.length > 400 ? { year: "2-digit" } : {}) }) });
        prev = i;
      }
    }
  }
  return out;
}

/**
 * Diverging columns: one per period, gains up in green, losses down in red,
 * from a shared zero line. Hover/focus shows the period, total and top movers.
 */
export function changeBars(container, accounts, dates, currency) {
  container.replaceChildren();
  container.classList.add("chart");
  const ps = periods(dates).map((p) => {
    const parts = accounts.map((a) => ({ a, v: effectBetween(a, p.start, p.end) })).filter((x) => sign(x.v));
    return { ...p, total: parts.reduce((s, x) => s + x.v, 0), parts: parts.sort((x, y) => Math.abs(y.v) - Math.abs(x.v)) };
  });
  if (!ps.length) {
    container.append(h("div", { class: "empty" }, "Not enough history yet. Check back after a few syncs."));
    return;
  }
  const width = Math.max(260, container.clientWidth || 640);
  const hasLoss = ps.some((p) => sign(p.total) < 0);
  // Leave room under the deepest loss for its label, above the date labels.
  const m = { top: 22, right: 12, bottom: hasLoss ? 46 : 28, left: 64 };
  const height = 222 + m.bottom;
  const pw = width - m.left - m.right, ph = height - m.top - m.bottom;
  const maxUp = Math.max(0, ...ps.map((p) => p.total)), maxDown = Math.min(0, ...ps.map((p) => p.total));
  const span = maxUp - maxDown || 1;
  const y = (v) => m.top + ((maxUp - v) / span) * ph;
  const slot = pw / ps.length;
  const bw = Math.max(4, Math.min(36, slot * 0.6));

  const root = svg("svg", { viewBox: `0 0 ${width} ${height}`, height, role: "img",
    "aria-label": `Gains and losses by ${dates.length <= 100 ? "week" : "month"}` });
  for (const t of [maxUp, 0, maxDown].filter((v, i, a) => a.indexOf(v) === i)) {
    root.append(svg("line", { class: t === 0 ? "baseline" : "gridline", x1: m.left, x2: m.left + pw, y1: y(t), y2: y(t) }));
    root.append(svg("text", { class: "tick", x: m.left - 8, y: y(t) + 4, "text-anchor": "end" },
      t === 0 ? "$0" : `${t > 0 ? "+" : "−"}${compactMoney(Math.abs(t), currency)}`));
  }
  const labelEvery = Math.ceil(ps.length / Math.max(2, Math.floor(pw / 56)));
  const directLabels = ps.length <= 14;
  const marks = ps.map((p, i) => {
    const cx = m.left + slot * i + slot / 2;
    const top = Math.min(y(p.total), y(0)), hgt = Math.max(sign(p.total) ? 2 : 0, Math.abs(y(p.total) - y(0)));
    const r = Math.min(4, bw / 2, hgt);
    // Rounded at the data end only; the zero end stays square.
    const up = p.total >= 0;
    const x0 = cx - bw / 2, x1 = cx + bw / 2, y0 = top, y1 = top + hgt;
    const d = up
      ? `M${x0},${y1}V${y0 + r}Q${x0},${y0} ${x0 + r},${y0}H${x1 - r}Q${x1},${y0} ${x1},${y0 + r}V${y1}Z`
      : `M${x0},${y0}V${y1 - r}Q${x0},${y1} ${x0 + r},${y1}H${x1 - r}Q${x1},${y1} ${x1},${y1 - r}V${y0}Z`;
    root.append(svg("path", { class: `bar-mark ${trendClass(p.total)}`, d }));
    if (directLabels && sign(p.total)) {
      root.append(svg("text", { class: "bar-label-svg", x: cx, y: up ? y0 - 6 : y1 + 14, "text-anchor": "middle" },
        `${p.total > 0 ? "+" : "−"}${compactMoney(Math.abs(p.total), currency)}`));
    }
    if (i % labelEvery === (ps.length - 1) % labelEvery) {
      root.append(svg("text", { class: "tick", x: cx, y: height - 8, "text-anchor": "middle" }, p.short));
    }
    return { cx, p };
  });

  const hit = svg("rect", { class: "plot-hit", x: m.left, y: m.top, width: pw, height: ph, tabindex: 0,
    "aria-label": "Gains and losses chart. Use left and right arrow keys to read each period." });
  const highlight = svg("rect", { class: "bar-hover", y: m.top, height: ph, width: slot, visibility: "hidden" });
  root.prepend(highlight);
  root.append(hit);
  const tip = h("div", { class: "tooltip", hidden: true });
  container.append(root, tip);

  let current = ps.length - 1;
  const show = (i) => {
    current = Math.max(0, Math.min(ps.length - 1, i));
    const { cx, p } = marks[current];
    highlight.setAttribute("x", cx - slot / 2);
    highlight.setAttribute("visibility", "visible");
    tip.replaceChildren(
      h("div", { class: "tt-value" }, trendValue(p.total, null, currency)),
      h("div", { class: "tt-row" }, p.label),
      ...p.parts.slice(0, 4).map((x) => h("div", { class: "tt-row small" },
        h("span", {}, x.a.name), trendValue(x.v, `${x.v > 0 ? "+" : "−"}${money(Math.abs(x.v), currency)}`, currency))),
      p.parts.length > 4 ? h("div", { class: "tt-row small" }, `and ${p.parts.length - 4} more`) : null,
    );
    tip.hidden = false;
    const scale = container.clientWidth / width;
    tip.style.left = `${Math.min(Math.max(cx * scale, 110), container.clientWidth - 110)}px`;
    tip.style.top = `${Math.min(y(p.total), y(0)) * scale}px`;
  };
  const hide = () => { highlight.setAttribute("visibility", "hidden"); tip.hidden = true; };
  hit.addEventListener("pointermove", (e) => {
    const rect = root.getBoundingClientRect();
    const px = ((e.clientX - rect.left) / rect.width) * width;
    show(Math.floor((px - m.left) / slot));
  });
  hit.addEventListener("pointerleave", hide);
  hit.addEventListener("focus", () => show(current));
  hit.addEventListener("blur", hide);
  hit.addEventListener("keydown", (e) => {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (step === undefined) return;
    e.preventDefault();
    show(current + step);
  });
  return ps;
}

/** Small line of one account's balance, colored by whether it helped or hurt net worth. */
export function sparkline(account, effect) {
  const vals = account.values;
  const i0 = firstDefined(vals);
  const width = 120, height = 32, pad = 3;
  const root = svg("svg", { class: "spark", viewBox: `0 0 ${width} ${height}`, width, height, "aria-hidden": "true" });
  if (i0 < 0) return root;
  const pts = vals.slice(i0);
  const nums = pts.filter((v) => v !== null);
  const lo = Math.min(...nums), hi = Math.max(...nums), range = hi - lo || 1;
  const x = (i) => pad + (pts.length === 1 ? (width - 2 * pad) / 2 : (i / (pts.length - 1)) * (width - 2 * pad));
  // Liabilities are drawn as owed, so "down" on the line is paying it off; the color says which is good.
  const y = (v) => (hi === lo ? height / 2 : pad + ((hi - v) / range) * (height - 2 * pad));
  const d = pts.map((v, i) => (v === null ? "" : `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`)).join("");
  root.append(svg("path", { class: `spark-line ${trendClass(effect)}`, d }));
  root.append(svg("circle", { class: `spark-dot ${trendClass(effect)}`, cx: x(pts.length - 1), cy: y(pts.at(-1)), r: 2.5 }));
  return root;
}

export { firstDefined, longDate };
