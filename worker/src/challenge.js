// The spending challenge: daily spending from SimpleFIN transactions, and friends whose Workers are paired
// with this one so each of you can see who spent less.
//
// Pairing: you make an invite (your Worker's address and a one-time secret) and send it to your friend.
// Their Worker sends the secret back to yours with a key yours can use to read theirs, and yours answers with
// a key theirs can use to read yours. Each side stores the other's key encrypted, and only a hash of its own.
//
// Your friend's Worker only ever reads /api/peer/feed, which has a score for each day and, if you choose,
// the dollars you spent. Never accounts, transactions, balances or your net worth.

import { shiftDay } from "../public/projection.js";
import {
  HttpError, json, readJson, now, localDay, encrypt, decrypt, sha256Hex, b64url, unb64url,
  getSetting, setSetting, accountValue, isForeign, isDay,
} from "./index.js";

const DAY = 86400;
export const FEED_DAYS = 90;
const BASELINE_DAYS = 30;           // "your usual" is your average day over this many days before
const MIN_BASELINE_DAYS = 7;        // and needs at least this many
export const SETTLE_DAYS = 3;       // today and the 2 days before can still change as banks post
const TRANSFER_WINDOW_DAYS = 4;     // the two sides of a transfer can post this many days apart
const FIRST_FETCH_DAYS = 60;
const FETCH_DAYS = 14;
const INVITE_SECONDS = DAY;
const FETCH_TIMEOUT_MS = 10_000;
const STALE_FEED_SECONDS = 10 * 60;
const KEY_RE = /^nwf_[A-Za-z0-9_-]{40,}$/;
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
  const from = shiftDay(localDay(env), -(FIRST_FETCH_DAYS + BASELINE_DAYS));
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

/**
 * Each day from the first transaction (at most `days` back) to today: what you spent, and that as a percent
 * of your usual day, the average of the 30 days before it. The percent is null until 7 days are known.
 */
export function dailySpending(txns, accountsById, today, days = FEED_DAYS) {
  const totals = new Map();
  let start = null;
  for (const t of txns) {
    const a = accountsById.get(t.account_id);
    if (!a || !countsForSpending(a)) continue;
    if (!start || t.day < start) start = t.day;
    totals.set(t.day, (totals.get(t.day) || 0) + counted(t, a).cents);
  }
  if (!start) return { start: null, days: [] };
  const spentOn = (day) => (day < start ? null : Math.max(0, totals.get(day) || 0));
  const first = shiftDay(today, 1 - days);
  const out = [];
  for (let day = start > first ? start : first; day <= today; day = shiftDay(day, 1)) {
    let sum = 0, n = 0;
    for (let k = 1; k <= BASELINE_DAYS; k++) {
      const v = spentOn(shiftDay(day, -k));
      if (v == null) break;
      sum += v; n++;
    }
    const spent = spentOn(day);
    const pct = n >= MIN_BASELINE_DAYS && sum > 0 ? Math.round((spent / (sum / n)) * 100) : null;
    out.push({ day, spent, pct });
  }
  return { start, days: out };
}

async function loadMine(env) {
  const today = localDay(env);
  const { results: accounts } = await env.DB.prepare("SELECT * FROM accounts").all();
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const { results: txns } = await env.DB.prepare(
    "SELECT * FROM transactions WHERE day >= ? AND day <= ? ORDER BY day DESC, id",
  ).bind(shiftDay(today, -(FEED_DAYS + BASELINE_DAYS)), today).all();
  return { today, accounts, byId, txns, ...dailySpending(txns, byId, today) };
}

const settledThrough = (today) => shiftDay(today, -SETTLE_DAYS);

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

/** What a friend's Worker gets: a score per day, and the dollars only if you chose to share them. */
async function feedFor(env, friend) {
  const mine = await loadMine(env);
  return {
    v: 1,
    name: (await myName(env)) || "Friend",
    share_spent: !!friend.share_spent,
    settled_through: settledThrough(mine.today),
    updated_at: Number(await getSetting(env, "last_sync_ok")) || null,
    days: mine.days.map((d) => (friend.share_spent ? { day: d.day, pct: d.pct, spent: d.spent } : { day: d.day, pct: d.pct })),
  };
}

const score = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v < 1e7 ? Math.round(v) : null);

/** Keeps only what this version understands from a friend's feed. */
export function cleanFeed(data) {
  if (!data || data.v !== 1 || !Array.isArray(data.days)) {
    throw new Error("Their Worker sent a feed this version can't read. Make sure you're both on the same version.");
  }
  const days = data.days.slice(-(FEED_DAYS + 10)).filter((d) => d && isDay(d.day)).map((d) => {
    const spent = score(d.spent);
    return spent == null ? { day: d.day, pct: score(d.pct) } : { day: d.day, pct: score(d.pct), spent };
  });
  return {
    name: cleanName(data.name) || "Friend",
    share_spent: data.share_spent === true,
    settled_through: isDay(data.settled_through) ? data.settled_through : null,
    updated_at: score(data.updated_at),
    days,
  };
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
    settled_through: settledThrough(mine.today),
    start: mine.start,
    days: mine.days,
    accounts: accounts.map((a) => ({ id: a.id, name: a.name, org: a.org, counts: countsForSpending(a), automatic: a.spending == null })),
    transactions: mine.txns.filter((t) => t.day >= recentFrom).slice(0, 300).flatMap((t) => {
      const a = mine.byId.get(t.account_id);
      if (!a || !countsForSpending(a)) return [];
      const c = counted(t, a);
      return [{ id: t.id, day: t.day, account: a.name, description: t.description, amount_cents: t.amount_cents, counted_cents: c.cents, why: c.why, choice: t.choice }];
    }),
    friends: friends.map((f) => ({
      id: f.id, name: f.name, url: f.url, share_spent: !!f.share_spent, fetched_at: f.fetched_at, error: f.error,
      feed: f.feed ? JSON.parse(f.feed) : null,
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
    const { share_spent } = await readJson(request);
    if (typeof share_spent !== "boolean") throw new HttpError(400, "Choose what to share.");
    await env.DB.prepare("UPDATE friends SET share_spent = ? WHERE id = ?").bind(share_spent ? 1 : 0, (await getFriend(env, m[1])).id).run();
    return json({ ok: true });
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
