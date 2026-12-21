// The spending challenge: spending by category from SimpleFIN transactions, side by side with friends whose
// Workers are paired with this one.
//
// Pairing: you make an invite (your Worker's address and a one-time secret) and send it to your friend.
// Their Worker sends the secret back to yours with a key yours can use to read theirs, and yours answers with
// a key theirs can use to read yours. Each side stores the other's key encrypted, and only a hash of its own.
//
// Your friend's Worker only ever reads /api/peer/feed: for this and last week and month, each category's share
// of your spending and, if you choose, the dollars; and, only if you choose it for that friend, your net worth
// and its trend. Never accounts, transactions or balances.

import { shiftDay } from "../public/projection.js";
import {
  HttpError, json, readJson, now, localDay, encrypt, decrypt, sha256Hex, b64url, unb64url,
  getSetting, setSetting, accountValue, isForeign, isDay, currentTotal,
} from "./index.js";

const DAY = 86400;
const LOOKBACK_DAYS = 70;           // enough for all of last month
const TRANSFER_WINDOW_DAYS = 4;     // the two sides of a transfer can post this many days apart
const FIRST_FETCH_DAYS = 60;
const FETCH_DAYS = 14;
const INVITE_SECONDS = DAY;
const FETCH_TIMEOUT_MS = 10_000;
const STALE_FEED_SECONDS = 10 * 60;
const KEY_RE = /^nwf_[A-Za-z0-9_-]{40,}$/;
const DAILY_DAYS = 366;             // the net worth trend is daily for a year, then weekly
const MAX_TREND_POINTS = 1500;
const SPENDING_NAME_RE = /checking|debit|spend|card|visa|master|amex|discover|credit/i;

// ---------------------------------------------------------------------------
// Transactions from SimpleFIN

/** When to ask SimpleFIN for transactions from: 60 days back the first time, then 14. */
export async function transactionsStart(env) {
  const any = await env.DB.prepare("SELECT 1 FROM transactions LIMIT 1").first();
  return now() - (any ? FETCH_DAYS : FIRST_FETCH_DAYS) * DAY;
}

/** Posted transactions from a SimpleFIN response. Pending ones are left until they post. */
export function parseTransactions(data, dayOf) {
  const out = [];
  for (const a of data.accounts || []) {
    if (a.id == null) continue;
    for (const t of a.transactions || []) {
      const cents = toCents(t.amount);
      const posted = Number(t.posted) || 0;
      if (t.id == null || cents == null || !posted || t.pending) continue;
      out.push({
        id: `${a.id}:${t.id}`,
        account_id: String(a.id),
        day: dayOf(Number(t.transacted_at) || posted),
        amount_cents: cents,
        description: String(t.description || t.payee || t.memo || "").slice(0, 200),
      });
    }
  }
  return out;
}

/** Saves the transactions in a SimpleFIN response and marks transfers again. Returns how many were in it. */
export async function saveTransactions(env, data) {
  const txns = parseTransactions(data, (sec) => localDay(env, new Date(sec * 1000)));
  const t = now();
  const stmts = txns.map((x) => env.DB.prepare(
    `INSERT INTO transactions (id, account_id, day, amount_cents, description, seen_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET day = excluded.day, amount_cents = excluded.amount_cents,
       description = excluded.description, seen_at = excluded.seen_at`,
  ).bind(x.id, x.account_id, x.day, x.amount_cents, x.description, t));
  await batched(env, stmts);
  await markTransfers(env);
  return txns.length;
}

const dayGap = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) / (DAY * 1000);

/**
 * Ids of transactions that move money between your own accounts: money out of one account and the same
 * amount into another within a few days. Each is matched once, to the closest day.
 */
export function findTransfers(txns) {
  const ids = new Set();
  for (const group of Map.groupBy(txns, (t) => Math.abs(t.amount_cents)).values()) {
    const ins = group.filter((t) => t.amount_cents > 0);
    if (!ins.length) continue;
    const outs = group.filter((t) => t.amount_cents < 0).sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
    for (const o of outs) {
      let best = null;
      for (const i of ins) {
        if (ids.has(i.id) || i.account_id === o.account_id) continue;
        const gap = dayGap(i.day, o.day);
        if (gap <= TRANSFER_WINDOW_DAYS && (!best || gap < dayGap(best.day, o.day))) best = i;
      }
      if (best) { ids.add(o.id); ids.add(best.id); }
    }
  }
  return ids;
}

async function markTransfers(env) {
  const from = shiftDay(localDay(env), -LOOKBACK_DAYS);
  const { results } = await env.DB.prepare(
    "SELECT id, account_id, day, amount_cents, transfer FROM transactions WHERE day >= ?",
  ).bind(from).all();
  const ids = findTransfers(results);
  const changed = results.filter((t) => !!t.transfer !== ids.has(t.id));
  await batched(env, changed.map((t) =>
    env.DB.prepare("UPDATE transactions SET transfer = ? WHERE id = ?").bind(ids.has(t.id) ? 1 : 0, t.id)));
}

// ---------------------------------------------------------------------------
// Daily spending

/** Owes money, like a credit card: money coming in there is a refund, not income. */
const cardLike = (a) => (a.flipped ? -a.balance_cents : a.balance_cents) < 0;

/** Checking and credit cards count unless you say otherwise; savings, brokerage and loans don't. */
export function countsForSpending(a) {
  if (a.spending != null) return !!a.spending;
  if (a.excluded || isForeign(a)) return false;
  return accountValue(a) < 0 || SPENDING_NAME_RE.test(a.name);
}

/**
 * How a transaction counts: the cents it adds to spending, and why. Money out counts; money back on a card
 * (a refund) takes off; deposits into checking and transfers between your accounts don't count.
 */
export function counted(t, account) {
  if (t.choice === "skip") return { cents: 0, why: "skipped" };
  if (t.choice === "count") return { cents: -t.amount_cents, why: t.amount_cents > 0 ? "refund" : "spent" };
  if (t.transfer) return { cents: 0, why: "transfer" };
  if (t.amount_cents < 0) return { cents: -t.amount_cents, why: "spent" };
  return cardLike(account) ? { cents: -t.amount_cents, why: "refund" } : { cents: 0, why: "deposit" };
}

// ---------------------------------------------------------------------------
// Categories

export const CATEGORIES = ["Groceries", "Dining", "Gas & transport", "Shopping", "Bills & utilities", "Subscriptions", "Entertainment", "Travel", "Health", "Other"];

// Built-in rules, checked in order, so "uber eats" is Dining before "uber" is transport. Each is a whole word
// or phrase in the description. Your own merchant rules come first.
const BUILT_IN = [
  ["Dining", "uber eats|ubereats|doordash|grubhub|postmates|starbucks|dunkin|mcdonald's|mcdonalds|chick-fil-a|chipotle|taco bell|wendy's|wendys|burger|pizza|subway|panera|sonic|domino's|dominos|kfc|popeyes|panda express|five guys|restaurant|cafe|coffee|diner|bakery|sushi|grill|tst"],
  ["Groceries", "kroger|aldi|whole foods|trader joe's|trader joe|safeway|publix|h-e-b|heb|costco|sams club|sam's club|meijer|wegmans|food lion|sprouts|hy-vee|giant eagle|instacart|grocery|groceries|supermarket"],
  ["Subscriptions", "netflix|spotify|hulu|disney plus|youtube|apple\\.com/bill|prime video|amazon prime|patreon|openai|chatgpt|anthropic|adobe|microsoft|icloud|twitch"],
  ["Gas & transport", "shell|exxon|exxonmobil|chevron|bp|marathon|speedway|circle k|quiktrip|qt|valero|sunoco|wawa|sheetz|casey's|caseys|racetrac|fuel|gas|uber|lyft|parking|toll|transit"],
  ["Entertainment", "steam|steamgames|playstation|xbox|nintendo|cinema|theater|theatre|amc|ticketmaster|stubhub|bowling|golf"],
  ["Bills & utilities", "electric|energy|water|utility|utilities|comcast|xfinity|spectrum|at&t|verizon|t-mobile|tmobile|insurance|geico|progressive|state farm|rent|mortgage"],
  ["Travel", "airline|airlines|delta air|united air|southwest|american air|hotel|marriott|hilton|hyatt|airbnb|expedia|booking\\.com"],
  ["Health", "pharmacy|cvs|walgreens|rite aid|dental|dentist|doctor|medical|clinic|hospital|gym|fitness"],
  ["Shopping", "amazon|amzn|target|walmart|wal-mart|best buy|ebay|etsy|home depot|lowe's|lowes|ikea|tj maxx|marshalls|kohl's|kohls|macy's|nike"],
].map(([category, words]) => [category, new RegExp(`(?:^|[^a-z0-9])(?:${words})(?=$|[^a-z0-9])`)]);

// Card and bank noise that says nothing about the merchant.
const NOISE = new Set(["pos", "debit", "purchase", "card", "checkcard", "check", "recurring", "payment", "sq", "tst", "sp", "py",
  "ach", "online", "web", "visa", "mc", "the", "www", "com", "inc", "llc", "co", "pending", "dbt", "crd", "pmt"]);

const merchantWords = (description) => String(description || "").toLowerCase()
  .replace(/[^a-z&' ]+/g, " ").split(/\s+/).filter((w) => w.length > 1 && !NOISE.has(w));

/** The merchant part of a description, like "blue bottle" from "SQ *BLUE BOTTLE COFFEE #123". */
export const merchantKey = (description) => merchantWords(description).slice(0, 2).join(" ");

/** The category for a description: your rule for its merchant if there is one, else a built-in rule, else Other. */
export function categorize(description, rules) {
  const words = " " + merchantWords(description).join(" ") + " ";
  for (const r of rules) if (words.includes(" " + r.pattern + " ")) return { category: r.category, rule: r.pattern };
  const text = String(description || "").toLowerCase();
  for (const [category, re] of BUILT_IN) if (re.test(text)) return { category, rule: null };
  return { category: "Other", rule: null };
}

async function loadRules(env) {
  const { results } = await env.DB.prepare("SELECT pattern, category FROM category_rules").all();
  return results.sort((a, b) => b.pattern.length - a.pattern.length);
}

// ---------------------------------------------------------------------------
// Spending by category for this week, last week, this month and last month

export const PERIODS = ["this_week", "last_week", "this_month", "last_month"];

/** Weeks start on Monday. */
export function periodRanges(today) {
  const monday = shiftDay(today, -((new Date(today + "T00:00:00Z").getUTCDay() + 6) % 7));
  const month = today.slice(0, 8) + "01";
  return {
    this_week: { from: monday, to: today },
    last_week: { from: shiftDay(monday, -7), to: shiftDay(monday, -1) },
    this_month: { from: month, to: today },
    last_month: { from: shiftDay(month, -1).slice(0, 8) + "01", to: shiftDay(month, -1) },
  };
}

/**
 * What you spent in each period, by category, biggest first, with each category's share of the total.
 * A category can't go below zero, so a big refund doesn't take from the others.
 */
export function spendingByPeriod(txns, accountsById, rules, today) {
  let start = null;
  const items = [];
  for (const t of txns) {
    const a = accountsById.get(t.account_id);
    if (!a || !countsForSpending(a)) continue;
    if (!start || t.day < start) start = t.day;
    const cents = counted(t, a).cents;
    if (cents) items.push({ day: t.day, cents, category: categorize(t.description, rules).category });
  }
  const periods = {};
  for (const [key, { from, to }] of Object.entries(periodRanges(today))) {
    const sums = new Map();
    for (const i of items) if (i.day >= from && i.day <= to) sums.set(i.category, (sums.get(i.category) || 0) + i.cents);
    const categories = [...sums].map(([name, cents]) => ({ name, cents: Math.max(0, cents) })).filter((c) => c.cents > 0)
      .sort((a, b) => b.cents - a.cents);
    const total = categories.reduce((s, c) => s + c.cents, 0);
    for (const c of categories) c.pct = Math.round((c.cents / total) * 100);
    periods[key] = { from, to, total, categories };
  }
  return { start, periods };
}

async function loadMine(env) {
  const today = localDay(env);
  const { results: accounts } = await env.DB.prepare("SELECT * FROM accounts").all();
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const rules = await loadRules(env);
  const { results: txns } = await env.DB.prepare(
    "SELECT * FROM transactions WHERE day >= ? AND day <= ? ORDER BY day DESC, id",
  ).bind(shiftDay(today, -LOOKBACK_DAYS), today).all();
  return { today, accounts, byId, rules, txns, ...spendingByPeriod(txns, byId, rules, today) };
}

// ---------------------------------------------------------------------------
// Net worth trend

/**
 * Days as [day, cents], oldest first: every day of the last year, and one day a week before that (the same
 * weekday as today), so the trend stays small however long the history is.
 */
export function thinTrend(points, today) {
  const dailyFrom = shiftDay(today, -DAILY_DAYS);
  const weekday = new Date(today + "T00:00:00Z").getUTCDay();
  const kept = points.filter(([day]) => day >= dailyFrom || new Date(day + "T00:00:00Z").getUTCDay() === weekday);
  return kept.slice(-MAX_TREND_POINTS);
}

/** Your net worth at the end of each saved day, ending on today's. */
async function networthTrend(env) {
  const today = localDay(env);
  const { total } = await currentTotal(env);
  const { results } = await env.DB.prepare("SELECT day, total_cents FROM snapshots WHERE day < ? ORDER BY day").bind(today).all();
  return thinTrend([...results.map((r) => [r.day, r.total_cents]), [today, total]], today);
}

const signed = (v) => (typeof v === "number" && Number.isFinite(v) && Math.abs(v) < 1e14 ? Math.round(v) : null);

/** A friend's trend as sent, keeping only well-formed days in order. */
export function cleanTrend(trend) {
  if (!Array.isArray(trend)) return [];
  const out = [];
  for (const p of trend.slice(-MAX_TREND_POINTS)) {
    if (!Array.isArray(p) || !isDay(p[0]) || signed(p[1]) == null) continue;
    if (out.length && p[0] <= out[out.length - 1][0]) continue;
    out.push([p[0], signed(p[1])]);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Pairing and feeds

const cleanName = (v) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
const newKey = () => "nwf_" + b64url(crypto.getRandomValues(new Uint8Array(32)));
const myName = async (env) => (await getSetting(env, "challenge_name")) || "";

/** A random id for this Worker, so it can't pair with itself through a second address. */
async function instanceId(env) {
  let id = await getSetting(env, "instance_id");
  if (!id) { id = crypto.randomUUID(); await setSetting(env, "instance_id", id); }
  return id;
}

function checkKey(v) {
  if (typeof v !== "string" || !KEY_RE.test(v)) throw new HttpError(502, "Your friend's Worker sent back something unexpected.");
  return v;
}

/** A Worker's origin. Plain http only when ALLOW_INSECURE_FRIENDS=1, for testing two Workers locally. */
function checkFriendUrl(env, value) {
  let u;
  try { u = new URL(String(value)); } catch { throw new HttpError(400, "That address isn't valid."); }
  const okProtocol = u.protocol === "https:" || (env.ALLOW_INSECURE_FRIENDS === "1" && u.protocol === "http:");
  if (!okProtocol || u.username || u.password || u.origin !== String(value).replace(/\/$/, "")) {
    throw new HttpError(400, "That address isn't valid. It should look like https://networth.someone.workers.dev");
  }
  return u.origin;
}

export function makeInvite(url, secret) {
  return "nwf1." + b64url(new TextEncoder().encode(JSON.stringify({ u: url, s: secret })));
}

export function parseInvite(text) {
  const m = String(text || "").replace(/\s+/g, "").match(/^nwf1\.([A-Za-z0-9_-]+)$/);
  try {
    const { u, s } = JSON.parse(new TextDecoder().decode(unb64url(m[1])));
    if (typeof u === "string" && typeof s === "string" && /^[A-Za-z0-9_-]{40,}$/.test(s)) return { url: u, secret: s };
  } catch {}
  throw new HttpError(400, "That doesn't look like an invite. It starts with nwf1.");
}

async function friendFromKey(request, env) {
  const m = (request.headers.get("Authorization") || "").match(/^Bearer\s+(\S+)$/);
  if (!m || !KEY_RE.test(m[1])) throw new HttpError(401, "A friend key is needed.");
  const row = await env.DB.prepare("SELECT * FROM friends WHERE my_key_hash = ?").bind(await sha256Hex(m[1])).first();
  if (!row) throw new HttpError(401, "This pairing no longer exists.");
  return row;
}

/** What a friend's Worker gets: each period's categories as shares of your total, and dollars only if you chose to share them. */
async function feedFor(env, friend) {
  const mine = await loadMine(env);
  const periods = {};
  for (const [key, p] of Object.entries(mine.periods)) {
    periods[key] = friend.share_spent
      ? p
      : { from: p.from, to: p.to, categories: p.categories.map((c) => ({ name: c.name, pct: c.pct })) };
  }
  const feed = {
    v: 2,
    name: (await myName(env)) || "Friend",
    share_spent: !!friend.share_spent,
    start: mine.start,
    updated_at: Number(await getSetting(env, "last_sync_ok")) || null,
    periods,
  };
  // Older versions ignore this, so the feed stays version 2.
  if (friend.share_networth) feed.networth = { trend: await networthTrend(env) };
  return feed;
}

const amount = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v < 1e14 ? Math.round(v) : null);

/** Keeps only what this version understands from a friend's feed. */
export function cleanFeed(data) {
  if (!data || data.v !== 2 || typeof data.periods !== "object" || !data.periods) {
    throw new Error("Their Worker sent a feed this version can't read. Make sure you're both on the latest version.");
  }
  const dollars = data.share_spent === true;
  const periods = {};
  for (const key of PERIODS) {
    const p = data.periods[key];
    if (!p || !isDay(p.from) || !isDay(p.to) || !Array.isArray(p.categories)) continue;
    const categories = p.categories.slice(0, CATEGORIES.length).filter((c) => c && CATEGORIES.includes(c.name)).map((c) => {
      const out = { name: c.name, pct: amount(c.pct) ?? 0 };
      if (dollars && amount(c.cents) != null) out.cents = amount(c.cents);
      return out;
    });
    periods[key] = { from: p.from, to: p.to, categories };
    if (dollars && amount(p.total) != null) periods[key].total = amount(p.total);
  }
  const out = {
    name: cleanName(data.name) || "Friend",
    share_spent: dollars,
    start: isDay(data.start) ? data.start : null,
    updated_at: amount(data.updated_at),
    periods,
  };
  const trend = cleanTrend(data.networth?.trend);
  if (trend.length) out.networth = { trend };
  return out;
}

async function pullFriend(env, f) {
  try {
    const key = await decrypt(env, f.their_key, "the key for " + f.name);
    let res;
    try {
      res = await fetch(f.url + "/api/peer/feed", {
        headers: { Authorization: "Bearer " + key, Accept: "application/json" },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch {
      throw new Error(`Couldn't reach ${f.name}'s Worker.`);
    }
    if (res.status === 401) throw new Error(`${f.name}'s Worker no longer accepts this pairing. They may have unpaired; invite them again.`);
    if (!res.ok) throw new Error(`${f.name}'s Worker returned ${res.status}. They may need to update to the version with the challenge.`);
    const feed = cleanFeed(await res.json().catch(() => null));
    await env.DB.prepare("UPDATE friends SET name = ?, feed = ?, fetched_at = ?, error = NULL WHERE id = ?")
      .bind(feed.name, JSON.stringify(feed), now(), f.id).run();
  } catch (e) {
    await env.DB.prepare("UPDATE friends SET fetched_at = ?, error = ? WHERE id = ?").bind(now(), String(e.message).slice(0, 300), f.id).run();
  }
}

/** Reads every friend's feed, or only those not read in the last 10 minutes. */
export async function pullFriends(env, staleOnly = false) {
  const { results } = await env.DB.prepare("SELECT * FROM friends").all();
  const due = staleOnly ? results.filter((f) => !f.fetched_at || now() - f.fetched_at > STALE_FEED_SECONDS) : results;
  await Promise.all(due.map((f) => pullFriend(env, f)));
}

async function addFriend(env, { name, url, theirKey, myKey }) {
  const id = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM friends WHERE url = ?").bind(url),
    env.DB.prepare("INSERT INTO friends (id, name, url, their_key, my_key_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(id, name, url, await encrypt(env, theirKey), await sha256Hex(myKey), now()),
  ]);
  return env.DB.prepare("SELECT * FROM friends WHERE id = ?").bind(id).first();
}

/** Your friend's Worker, after they pasted your invite. */
async function acceptInvite(request, env) {
  const body = await readJson(request);
  const secret = String(body.secret || "");
  if (!/^[A-Za-z0-9_-]{40,}$/.test(secret)) throw new HttpError(400, "Invalid invite.");
  const url = checkFriendUrl(env, body.url);
  if (url === new URL(request.url).origin || body.instance === (await instanceId(env))) {
    throw new HttpError(400, "That's your own invite. Send it to your friend to paste into their Worker.");
  }
  const theirKey = checkKey(body.key);
  // Deleting it first means an invite works once, even if it's used twice at the same moment.
  const { meta } = await env.DB.prepare("DELETE FROM friend_invites WHERE secret_hash = ? AND expires_at > ?")
    .bind(await sha256Hex(secret), now()).run();
  if (!meta.changes) throw new HttpError(404, "That invite has expired or was already used. Ask for a new one.");
  const myKey = newKey();
  await addFriend(env, { name: cleanName(body.name) || "Friend", url, theirKey, myKey });
  return json({ key: myKey, name: (await myName(env)) || "Friend" });
}

/** Routes your friend's Worker calls. Returns null for anything else. */
export async function peerApi(request, env, path, method) {
  if (path === "/api/peer/accept" && method === "POST") return acceptInvite(request, env);
  if (path === "/api/peer/feed" && method === "GET") return json(await feedFor(env, await friendFromKey(request, env)));
  if (path === "/api/peer/unpair" && method === "POST") {
    const f = await friendFromKey(request, env);
    await env.DB.prepare("DELETE FROM friends WHERE id = ?").bind(f.id).run();
    return json({ ok: true });
  }
  return null;
}

// ---------------------------------------------------------------------------
// The Challenge tab (admin only)

async function setName(env, value) {
  const name = cleanName(value);
  if (!name) throw new HttpError(400, "Enter the name your friends will see.");
  await setSetting(env, "challenge_name", name);
  return name;
}

async function challengeState(env) {
  await pullFriends(env, true);
  const mine = await loadMine(env);
  const { results: friends } = await env.DB.prepare("SELECT * FROM friends ORDER BY created_at").all();
  const invite = await env.DB.prepare("SELECT MAX(expires_at) AS at FROM friend_invites WHERE expires_at > ?").bind(now()).first();
  const accounts = mine.accounts.filter((a) => !isForeign(a));
  const recentFrom = shiftDay(mine.today, -29);
  return {
    name: await myName(env),
    today: mine.today,
    start: mine.start,
    periods: mine.periods,
    categories: CATEGORIES,
    rules: [...mine.rules].sort((a, b) => a.pattern.localeCompare(b.pattern)),
    accounts: accounts.map((a) => ({ id: a.id, name: a.name, org: a.org, counts: countsForSpending(a), automatic: a.spending == null })),
    transactions: mine.txns.filter((t) => t.day >= recentFrom).slice(0, 300).flatMap((t) => {
      const a = mine.byId.get(t.account_id);
      if (!a || !countsForSpending(a)) return [];
      const c = counted(t, a);
      const { category, rule } = categorize(t.description, mine.rules);
      return [{
        id: t.id, day: t.day, account: a.name, description: t.description, amount_cents: t.amount_cents,
        counted_cents: c.cents, why: c.why, choice: t.choice, category, rule, merchant: merchantKey(t.description),
      }];
    }),
    // Yours, to show beside a friend who shares theirs.
    networth: friends.some((f) => f.feed && JSON.parse(f.feed).networth) ? await networthTrend(env) : null,
    friends: friends.map((f) => ({
      id: f.id, name: f.name, url: f.url, share_spent: !!f.share_spent, share_networth: !!f.share_networth,
      fetched_at: f.fetched_at, error: f.error, feed: f.feed ? JSON.parse(f.feed) : null,
    })),
    invite_expires_at: invite?.at || null,
  };
}

async function getFriend(env, id) {
  const f = await env.DB.prepare("SELECT * FROM friends WHERE id = ?").bind(id).first();
  if (!f) throw new HttpError(404, "That friend is no longer paired.");
  return f;
}

/** Admin routes for the Challenge tab. Returns null for anything else. */
export async function challengeApi(request, env, path, method) {
  let m;
  if (path === "/api/challenge" && method === "GET") return json(await challengeState(env));
  if (path === "/api/challenge/name" && method === "PUT") {
    return json({ name: await setName(env, (await readJson(request)).name) });
  }
  if ((m = path.match(/^\/api\/challenge\/accounts\/([^/]+)$/)) && method === "PATCH") {
    const { counts } = await readJson(request);
    if (counts !== null && typeof counts !== "boolean") throw new HttpError(400, "Choose whether the account counts.");
    await env.DB.prepare("UPDATE accounts SET spending = ? WHERE id = ?")
      .bind(counts === null ? null : counts ? 1 : 0, decodeURIComponent(m[1])).run();
    return json({ ok: true });
  }
  if ((m = path.match(/^\/api\/challenge\/transactions\/([^/]+)$/)) && method === "PATCH") {
    const { choice } = await readJson(request);
    if (![null, "count", "skip"].includes(choice)) throw new HttpError(400, "Choose count, skip or automatic.");
    await env.DB.prepare("UPDATE transactions SET choice = ? WHERE id = ?").bind(choice, decodeURIComponent(m[1])).run();
    return json({ ok: true });
  }

  if (path === "/api/challenge/rules" && method === "PUT") {
    // Puts every transaction from the same merchant in this category, now and later.
    const { transaction, category } = await readJson(request);
    if (!CATEGORIES.includes(category)) throw new HttpError(400, "Choose a category.");
    const t = await env.DB.prepare("SELECT description FROM transactions WHERE id = ?").bind(String(transaction || "")).first();
    if (!t) throw new HttpError(404, "That transaction no longer exists.");
    const pattern = merchantKey(t.description);
    if (!pattern) throw new HttpError(400, "Couldn't tell the merchant from this description.");
    await env.DB.prepare("INSERT INTO category_rules (pattern, category) VALUES (?, ?) ON CONFLICT(pattern) DO UPDATE SET category = excluded.category")
      .bind(pattern, category).run();
    return json({ pattern, category });
  }
  if ((m = path.match(/^\/api\/challenge\/rules\/([^/]+)$/)) && method === "DELETE") {
    await env.DB.prepare("DELETE FROM category_rules WHERE pattern = ?").bind(decodeURIComponent(m[1])).run();
    return json({ ok: true });
  }

  if (path === "/api/friends/invite" && method === "POST") {
    await setName(env, (await readJson(request)).name);
    const secret = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const expires = now() + INVITE_SECONDS;
    // One invite at a time: making a new one cancels the last.
    await env.DB.batch([
      env.DB.prepare("DELETE FROM friend_invites"),
      env.DB.prepare("INSERT INTO friend_invites (secret_hash, expires_at) VALUES (?, ?)").bind(await sha256Hex(secret), expires),
    ]);
    return json({ invite: makeInvite(new URL(request.url).origin, secret), expires_at: expires });
  }
  if (path === "/api/friends/invite" && method === "DELETE") {
    await env.DB.prepare("DELETE FROM friend_invites").run();
    return json({ ok: true });
  }
  if (path === "/api/friends/join" && method === "POST") return joinFriend(request, env);
  if ((m = path.match(/^\/api\/friends\/([^/]+)$/)) && method === "PATCH") {
    const body = await readJson(request);
    const f = await getFriend(env, m[1]);
    const choices = ["share_spent", "share_networth"].filter((k) => k in body);
    if (!choices.length || choices.some((k) => typeof body[k] !== "boolean")) throw new HttpError(400, "Choose what to share.");
    await env.DB.batch(choices.map((k) => env.DB.prepare(`UPDATE friends SET ${k} = ? WHERE id = ?`).bind(body[k] ? 1 : 0, f.id)));
    return json({ ok: true });
  }
  if ((m = path.match(/^\/api\/friends\/([^/]+)\/preview$/)) && method === "GET") {
    // Your feed as this friend's Worker keeps it: what it reads, after the same checks it runs.
    const feed = await feedFor(env, await getFriend(env, m[1]));
    return json(cleanFeed(JSON.parse(JSON.stringify(feed))));
  }
  if ((m = path.match(/^\/api\/friends\/([^/]+)\/refresh$/)) && method === "POST") {
    await pullFriend(env, await getFriend(env, m[1]));
    return json({ ok: true });
  }
  if ((m = path.match(/^\/api\/friends\/([^/]+)$/)) && method === "DELETE") {
    const f = await getFriend(env, m[1]);
    // Tell their Worker too, so it stops showing you. If it can't be reached, their reads fail from now on anyway.
    try {
      await fetch(f.url + "/api/peer/unpair", {
        method: "POST",
        headers: { Authorization: "Bearer " + (await decrypt(env, f.their_key, "the key for " + f.name)) },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch {}
    await env.DB.prepare("DELETE FROM friends WHERE id = ?").bind(f.id).run();
    return json({ ok: true });
  }
  return null;
}

/** You pasted a friend's invite: hand their Worker a key to read yours, and get one to read theirs. */
async function joinFriend(request, env) {
  const body = await readJson(request);
  const name = await setName(env, body.name);
  const invite = parseInvite(body.invite);
  const url = checkFriendUrl(env, invite.url);
  const own = new URL(request.url).origin;
  if (url === own) throw new HttpError(400, "That's your own invite. Send it to your friend to paste into their Worker.");
  const myKey = newKey();
  let res;
  try {
    res = await fetch(url + "/api/peer/accept", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ secret: invite.secret, url: own, key: myKey, name, instance: await instanceId(env) }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch {
    throw new HttpError(502, `Couldn't reach your friend's Worker at ${url}.`);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new HttpError(res.status === 404 || res.status === 400 ? res.status : 502,
      data.error || `Your friend's Worker returned ${res.status}. They may need to update to the version with the challenge.`);
  }
  const friend = await addFriend(env, { name: cleanName(data.name) || "Friend", url, theirKey: checkKey(data.key), myKey });
  await pullFriend(env, friend);
  return json({ ok: true, name: friend.name });
}

// ---------------------------------------------------------------------------
// Helpers

function toCents(v) {
  const n = Number(String(v ?? "").replace(/[$,\s]/g, ""));
  return Number.isFinite(n) && String(v ?? "").trim() !== "" ? Math.round(n * 100) : null;
}

/** D1 runs a batch as one transaction; this keeps each one a reasonable size. */
async function batched(env, stmts, size = 100) {
  for (let i = 0; i < stmts.length; i += size) await env.DB.batch(stmts.slice(i, i + size));
}
