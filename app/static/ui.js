// DOM + formatting helpers. Text always goes in via text nodes, never innerHTML,
// because names come from banks/SimpleFIN and must be treated as untrusted.

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  setAttrs(el, attrs);
  appendChildren(el, children);
  return el;
}

export function svg(tag, attrs = {}, ...children) {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  setAttrs(el, attrs);
  appendChildren(el, children);
  return el;
}

function setAttrs(el, attrs) {
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "style" && typeof v === "object") Object.assign(el.style, v);
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
    else if (k === "dataset") Object.assign(el.dataset, v);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
}

function appendChildren(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c === undefined || c === null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

const fmtCache = new Map();
function currencyFmt(currency, opts = {}) {
  const key = currency + JSON.stringify(opts);
  if (!fmtCache.has(key)) {
    let f;
    try {
      f = new Intl.NumberFormat(undefined, { style: "currency", currency, ...opts });
    } catch {
      f = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2, ...opts });
    }
    fmtCache.set(key, f);
  }
  return fmtCache.get(key);
}

export const money = (v, currency = "USD") => currencyFmt(currency).format(v ?? 0);
export const compactMoney = (v, currency = "USD") =>
  Math.abs(v) < 10000
    ? currencyFmt(currency, { maximumFractionDigits: 0 }).format(v)
    : currencyFmt(currency, { notation: "compact", maximumFractionDigits: 1 }).format(v);

const parseDay = (d) => new Date(`${d}T12:00:00`);
export const shortDate = (d) => parseDay(d).toLocaleDateString(undefined, { month: "short", day: "numeric" });
export const longDate = (d) => parseDay(d).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });

/** Today's date in the browser's time zone, as YYYY-MM-DD. */
export function localToday() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** A timestamp shown as a local calendar date. */
export const localDate = (iso) => new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });

export function timeAgo(iso) {
  if (!iso) return "never";
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  const days = Math.floor(s / 86400);
  return days === 1 ? "yesterday" : `${days} days ago`;
}

export const TYPE_LABELS = {
  checking: "Checking", savings: "Savings", credit_card: "Credit card", loan: "Loan",
  mortgage: "Mortgage", line_of_credit: "Line of credit", investment: "Investment",
  retirement: "Retirement", crypto: "Crypto", property: "Property", vehicle: "Vehicle",
  cash: "Cash", other: "Other",
};
export const LIABILITY_TYPES = new Set(["credit_card", "loan", "mortgage", "line_of_credit"]);
export const typeLabel = (t) => TYPE_LABELS[t] ?? t;

let toastTimer;
export function toast(message) {
  const el = document.getElementById("toast");
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 3500);
}

/** Modal dialog; resolves when closed. build(close) returns the body nodes. */
export function openDialog(title, build) {
  return new Promise((resolve) => {
    const dlg = h("dialog", { "aria-label": title });
    const close = (value) => { dlg.close(); dlg.remove(); resolve(value); };
    dlg.append(h("div", { class: "dialog-body" }, h("h2", {}, title), build(close)));
    dlg.addEventListener("cancel", (e) => { e.preventDefault(); close(undefined); });
    document.body.append(dlg);
    dlg.showModal();
  });
}

export function confirmDialog(title, message, confirmLabel = "Confirm", danger = false) {
  return openDialog(title, (close) => [
    h("p", { class: "muted" }, message),
    h("div", { class: "dialog-actions" },
      h("button", { type: "button", onclick: () => close(false) }, "Cancel"),
      h("button", { type: "button", class: danger ? "primary danger" : "primary", onclick: () => close(true) }, confirmLabel)),
  ]);
}
