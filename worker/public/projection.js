// Dates, payment schedules and projections. The Worker imports this too, so a projected payment
// always lands on the day the real one will be posted. Days are YYYY-MM-DD.

const DAY_MS = 86400000;
export const daysBetween = (from, to) => Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS);

export function shiftDay(day, delta) {
  const d = new Date(day + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

/** The same day `months` later (or earlier, if negative), or that month's last day if it is too short. */
export function addMonths(day, months, monthDay = Number(day.slice(8))) {
  const [year, month] = day.split("-").map(Number);
  const last = new Date(Date.UTC(year, month + months, 0)).getUTCDate();
  return new Date(Date.UTC(year, month - 1 + months, Math.min(monthDay, last))).toISOString().slice(0, 10);
}

/** The payment day after `day`. Monthly payments use the last day of months that are too short. */
export function nextPaymentDay(day, frequency, monthDay) {
  if (frequency !== "monthly") return shiftDay(day, frequency === "weekly" ? 7 : 14);
  return addMonths(day, 1, monthDay);
}

const PAYOFF_LIMIT_MONTHS = 1200;

/**
 * What will be owed over the next `months`, with the debt's real payments and interest added daily.
 * `payoff` is the day it reaches zero, even past the end of `points`, or null if it never does within
 * 100 years; `grows` then says whether that is because the payments don't cover the interest.
 * To try a change, `once` is paid today and `monthly` is paid every month on top of the schedule.
 */
export function projectDebt(owed, debt, today, months, { monthly = 0, once = 0 } = {}) {
  const daily = (debt.rate || 0) / 100 / 365;
  const end = addMonths(today, months);
  const points = [];
  const add = (day, cents) => points.push({ day, v: Math.round(cents) });
  const grown = (cents, from, to) => cents * (1 + daily) ** daysBetween(from, to);

  if (once) {
    owed = Math.max(owed - once, 0);
    add(today, owed);
    if (!owed) { add(end, 0); return { points, payoff: today, interest: 0, grows: false }; }
  }
  if (!debt.payment_cents && !monthly) {
    for (let m = 1; m <= months; m++) add(addMonths(today, m), grown(owed, today, addMonths(today, m)));
    return { points, payoff: null, interest: null, grows: daily > 0 };
  }

  const start = owed, limit = addMonths(today, PAYOFF_LIMIT_MONTHS);
  let day = today, interest = 0, payoff = null, ended = false;
  let scheduled = debt.payment_cents ? debt.next_day : null;
  let extra = monthly ? debt.next_day || addMonths(today, 1) : null;
  const extraDay = (debt.frequency === "monthly" && debt.month_day) || Number((extra || today).slice(8));
  while (!payoff) {
    const due = !extra || (scheduled && scheduled <= extra) ? scheduled : extra;
    if (due > limit) break;
    let payment = 0;
    if (due === scheduled) { payment += debt.payment_cents; scheduled = nextPaymentDay(due, debt.frequency, debt.month_day); }
    if (due === extra) { payment += monthly; extra = addMonths(due, 1, extraDay); }
    if (due > end && !ended) { if (day < end) add(end, grown(owed, day, end)); ended = true; }
    const before = shiftDay(due, -1);
    // The day before too, so a payment shows as a step and not a slope.
    if (!ended && before > day) add(before, grown(owed, day, before));
    const withInterest = grown(owed, day, due);
    interest += withInterest - owed;
    owed = Math.max(withInterest - payment, 0);
    if (owed < 0.5) { owed = 0; payoff = due; }
    day = due;
    if (!ended) add(due, owed);
  }
  if (payoff && payoff < end) add(end, 0);
  return { points, payoff, interest: payoff ? Math.round(interest) : null, grows: !payoff && owed >= start };
}

export const TREND_WINDOW_DAYS = 90;
export const TREND_MIN_POINTS = 30;

const DAYS_A_MONTH = 365 / 12;

/**
 * Continues the trend of the last 90 days from the latest balance, with `extra` added every month. With too
 * little history there are no `points`, and `saved` says how many days there are.
 *
 * The trend is the best straight line through the balances. The range treats each day's other movement as
 * random, so it widens with time, and it includes the doubt in the trend itself. If balances behaved that
 * way, about 8 in 10 would end up inside.
 */
export function projectTrend(history, months, extra = 0) {
  const now = history[history.length - 1];
  const recent = history.filter((p) => p.day >= shiftDay(now.day, -TREND_WINDOW_DAYS));
  if (recent.length < TREND_MIN_POINTS) return { points: [], saved: recent.length };

  const xs = recent.map((p) => daysBetween(recent[0].day, p.day));
  const mean = (list) => list.reduce((s, n) => s + n, 0) / list.length;
  const mx = mean(xs), mv = mean(recent.map((p) => p.v));
  const slope = recent.reduce((s, p, i) => s + (xs[i] - mx) * (p.v - mv), 0) / xs.reduce((s, x) => s + (x - mx) ** 2, 0);

  const moves = recent.slice(1).map((p, i) => {
    const gap = xs[i + 1] - xs[i];
    return (p.v - recent[i].v - slope * gap) ** 2 / gap;
  });
  const variance = mean(moves), span = xs[xs.length - 1];

  const total = daysBetween(now.day, addMonths(now.day, months));
  const step = Math.max(1, Math.floor(total / 180));
  const points = [];
  for (let h = step; ; h += step) {
    h = Math.min(h, total);
    // 6/5 is the extra uncertainty of a line fitted through a random walk.
    const spread = 1.28 * Math.sqrt(variance * (h + (1.2 * h * h) / span));
    const v = now.v + (slope + extra / DAYS_A_MONTH) * h;
    points.push({ day: shiftDay(now.day, h), v: Math.round(v) || 0, low: Math.round(v - spread) || 0, high: Math.round(v + spread) || 0 });
    if (h === total) break;
  }
  return { points, monthly: slope * DAYS_A_MONTH + extra, days: span };
}

/** The day a steady `monthly` change closes the gap `remaining`, or null if it doesn't within 100 years. */
export function dayReached(remaining, monthly, today) {
  const days = Math.ceil((remaining / monthly) * DAYS_A_MONTH - 1e-6);
  return monthly > 0 && days <= 36500 ? shiftDay(today, days) : null;
}

/** The steady monthly change that closes the gap `remaining` by `day`. */
export const monthlyNeeded = (remaining, today, day) => (remaining / daysBetween(today, day)) * DAYS_A_MONTH;
