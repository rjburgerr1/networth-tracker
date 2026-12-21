// Net worth Worker: syncs SimpleFIN on a schedule, keeps daily history in D1, and serves
// the admin page, the wall monitor and the Android widget.
//
// Secrets (npx wrangler secret put NAME):
//   ADMIN_PASSWORD        password for the admin page
//   APP_SECRET            long random string; signs sessions and encrypts the SimpleFIN access URL
//   SIMPLEFIN_ACCESS_URL  optional; otherwise connect from the admin page

import { nextPaymentDay, shiftDay } from "../public/projection.js";
import { challengeApi, peerApi, pullFriends, saveTransactions, transactionsStart } from "./challenge.js";
import { plaidApi, plaidStatus, syncPlaid } from "./plaid.js";

const DAY = 86400;
const SESSION_SECONDS = 30 * DAY;
const STALE_AFTER_SECONDS = 3 * DAY;
const MIN_MANUAL_SYNC_SECONDS = 15 * 60;
const LOCKOUT_WINDOW_SECONDS = 15 * 60;
const LOCKOUT_MAX_FAILURES = 5;
const PAIRING_SECONDS = 10 * 60;
const MAX_PENDING_PAIRINGS = 20;
const TREND_DAYS = 90;
const BASE_CURRENCY = "USD";

export default {
  async fetch(request, env, ctx) {
    try {
      checkConfig(env);
      const url = new URL(request.url);
      if (url.pathname.startsWith("/api/")) return await api(request, env, url, ctx);
      return env.ASSETS.fetch(request);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      console.error(e);
      return json({ error: "Something went wrong on the server." }, 500);
    }
  },

  async scheduled(_event, env, ctx) {
    checkConfig(env);
    ctx.waitUntil(syncSimplefin(env).catch((e) => console.error("scheduled sync", e)));
    ctx.waitUntil(pullFriends(env).catch((e) => console.error("friend feeds", e)));
    ctx.waitUntil(syncPlaid(env).then(() => snapshot(env)).catch((e) => console.error("plaid sync", e)));
  },
};

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function checkConfig(env) {
  if (!env.ADMIN_PASSWORD || !env.APP_SECRET || env.APP_SECRET.length < 24) {
    throw new HttpError(500, "Set the ADMIN_PASSWORD and APP_SECRET secrets (APP_SECRET at least 24 characters).");
  }
}

// ---------------------------------------------------------------------------
// Routing

async function api(request, env, url, ctx) {
  const path = url.pathname;
  const method = request.method;

  if (method !== "GET" && method !== "HEAD") checkSameOrigin(request, url);

  if (path === "/api/login" && method === "POST") return login(request, env);
  if (path === "/api/logout" && method === "POST") return logout();

  if (path === "/api/pair/start" && method === "POST") return startPairing(request, env);

  if (path === "/api/summary" && method === "GET") {
    if (!(await isAdmin(request, env)) && !(await checkReadKey(request, env, ctx))) {
      throw new HttpError(401, "A read key or sign-in is needed.");
    }
    return json(await summary(env), 200, { "Cache-Control": "no-store" });
  }

  // Called by a paired friend's Worker, with its own key.
  const peer = await peerApi(request, env, path, method);
  if (peer) return peer;

  // Everything below needs the admin session.
  if (!(await isAdmin(request, env))) throw new HttpError(401, "Please sign in.");

  const challenge = await challengeApi(request, env, path, method);
  if (challenge) return challenge;

  const plaidResult = await plaidApi(request, env, path, method);
  if (plaidResult) {
    if (method !== "GET") await snapshot(env);
    return plaidResult;
  }

  if (path === "/api/state" && method === "GET") return json(await adminState(env));
  if (path === "/api/history" && method === "GET") return json(await totalHistory(env));
  if (path === "/api/connect" && method === "POST") return connect(request, env);
  if (path === "/api/connect" && method === "DELETE") {
    await env.DB.prepare("DELETE FROM settings WHERE key IN ('access_url', 'last_errors', 'last_error')").run();
    return json({ ok: true });
  }
  if (path === "/api/sync" && method === "POST") {
    const results = [];
    if (await getAccessUrl(env)) {
      const last = Number(await getSetting(env, "last_sync_attempt")) || 0;
      if (now() - last < MIN_MANUAL_SYNC_SECONDS) {
        throw new HttpError(429, "Synced less than 15 minutes ago. SimpleFIN asks apps to check at most 24 times a day.");
      }
      results.push(await syncSimplefin(env));
    }
    const plaid = await syncPlaid(env);
    if (!plaid.skipped) results.push(plaid);
    await snapshot(env);
    if (!results.length) return json({ ok: false, message: "Nothing is connected yet. Connect a bank in the Integrations tab." }, 400);
    const result = { ok: results.every((r) => r.ok), message: results.map((r) => r.message).join(" ") };
    return json(result, result.ok ? 200 : 502);
  }

  let m;
  if ((m = path.match(/^\/api\/history\/([^/]+)$/)) && method === "GET") {
    return json(await itemHistory(env, decodeURIComponent(m[1])));
  }
  if ((m = path.match(/^\/api\/goals(?:\/([^/]+))?$/))) {
    const id = decodeURIComponent(m[1] || ""); // none: the net worth total
    if (method === "PUT") return setGoal(request, env, id);
    if (method === "DELETE") {
      await env.DB.prepare("DELETE FROM goals WHERE item_id = ?").bind(id).run();
      return json({ ok: true });
    }
  }
  if ((m = path.match(/^\/api\/accounts\/([^/]+)$/)) && method === "PATCH") {
    const body = await readJson(request);
    const id = decodeURIComponent(m[1]);
    for (const field of ["excluded", "flipped"]) {
      if (typeof body[field] === "boolean") {
        await env.DB.prepare(`UPDATE accounts SET ${field} = ? WHERE id = ?`).bind(body[field] ? 1 : 0, id).run();
      }
    }
    await snapshot(env);
    return json({ ok: true });
  }
  if ((m = path.match(/^\/api\/accounts\/([^/]+)$/)) && method === "DELETE") {
    const id = decodeURIComponent(m[1]);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM balance_history WHERE item_id = ?").bind(id),
      env.DB.prepare("DELETE FROM goals WHERE item_id = ?").bind(id),
      env.DB.prepare("DELETE FROM transactions WHERE account_id = ?").bind(id),
      env.DB.prepare("DELETE FROM accounts WHERE id = ?").bind(id),
    ]);
    await snapshot(env);
    return json({ ok: true });
  }

  if (path === "/api/manual" && method === "POST") {
    const { name, cents } = parseManual(await readJson(request));
    await checkNotDebt(env, name);
    await env.DB.prepare("INSERT INTO manual_entries (id, name, amount_cents, created_at) VALUES (?, ?, ?, ?)")
      .bind(crypto.randomUUID(), name, cents, now()).run();
    await snapshot(env);
    return json({ ok: true });
  }
  if ((m = path.match(/^\/api\/manual\/([^/]+)$/)) && method === "PATCH") {
    const { name, cents } = parseManual(await readJson(request));
    await checkNotDebt(env, name);
    await env.DB.prepare("UPDATE manual_entries SET name = ?, amount_cents = ? WHERE id = ?").bind(name, cents, m[1]).run();
    await snapshot(env);
    return json({ ok: true });
  }
  if ((m = path.match(/^\/api\/manual\/([^/]+)$/)) && method === "DELETE") {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM balance_history WHERE item_id = ?").bind(m[1]),
      env.DB.prepare("DELETE FROM goals WHERE item_id = ?").bind(m[1]),
      env.DB.prepare("DELETE FROM manual_entries WHERE id = ?").bind(m[1]),
    ]);
    await snapshot(env);
    return json({ ok: true });
  }

  if (path === "/api/debts" && method === "POST") return addDebt(request, env);
  if ((m = path.match(/^\/api\/debts\/([^/]+)$/)) && method === "PATCH") return editDebt(request, env, m[1]);
  if ((m = path.match(/^\/api\/debts\/([^/]+)$/)) && method === "DELETE") {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM debt_events WHERE debt_id = ?").bind(m[1]),
      env.DB.prepare("DELETE FROM debts WHERE id = ?").bind(m[1]),
    ]);
    await snapshot(env);
    return json({ ok: true });
  }
  if ((m = path.match(/^\/api\/debts\/([^/]+)\/events$/)) && method === "POST") return addDebtEvent(request, env, m[1]);
  if ((m = path.match(/^\/api\/debts\/([^/]+)\/events\/(\d+)$/)) && method === "DELETE") {
    return undoDebtEvent(env, m[1], Number(m[2]));
  }

  if (path === "/api/pair/approve" && method === "POST") return approvePairing(request, env);
  if (path === "/api/keys" && method === "POST") {
    const body = await readJson(request);
    const name = String(body.name || "Display").trim().slice(0, 40) || "Display";
    const key = "nwk_" + b64url(crypto.getRandomValues(new Uint8Array(32)));
    await env.DB.prepare("INSERT INTO read_keys (id, name, key_hash, created_at) VALUES (?, ?, ?, ?)")
      .bind(crypto.randomUUID(), name, await sha256Hex(key), now()).run();
    // The key is shown once and never stored in plain text.
    return json({ key, name });
  }
  if ((m = path.match(/^\/api\/keys\/([^/]+)$/)) && method === "DELETE") {
    await env.DB.prepare("DELETE FROM read_keys WHERE id = ?").bind(m[1]).run();
    return json({ ok: true });
  }

  throw new HttpError(404, "Not found.");
}

// ---------------------------------------------------------------------------
// Auth

function checkSameOrigin(request, url) {
  // Session cookies are SameSite=Strict; this is a second guard against cross-site posts.
  const origin = request.headers.get("Origin");
  if (origin && origin !== url.origin) throw new HttpError(403, "Cross-site request refused.");
}

async function login(request, env) {
  const since = now() - LOCKOUT_WINDOW_SECONDS;
  await env.DB.prepare("DELETE FROM login_failures WHERE at < ?").bind(since).run();
  const { n } = await env.DB.prepare("SELECT COUNT(*) AS n FROM login_failures").first();
  if (n >= LOCKOUT_MAX_FAILURES) throw new HttpError(429, "Too many wrong passwords. Try again in 15 minutes.");

  const { password } = await readJson(request);
  if (typeof password !== "string" || !(await safeEqual(env, password, env.ADMIN_PASSWORD))) {
    await env.DB.prepare("INSERT INTO login_failures (at) VALUES (?)").bind(now()).run();
    throw new HttpError(401, "Wrong password.");
  }
  const exp = now() + SESSION_SECONDS;
  const token = `${exp}.${await hmac(env, "session:" + exp)}`;
  return json({ ok: true }, 200, {
    "Set-Cookie": `nw_session=${token}; Path=/; Max-Age=${SESSION_SECONDS}; HttpOnly; Secure; SameSite=Strict`,
  });
}

function logout() {
  return json({ ok: true }, 200, { "Set-Cookie": "nw_session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict" });
}

async function isAdmin(request, env) {
  const cookie = request.headers.get("Cookie") || "";
  const m = cookie.match(/(?:^|;\s*)nw_session=(\d+)\.([A-Za-z0-9_-]+)/);
  if (!m) return false;
  const exp = Number(m[1]);
  if (exp < now()) return false;
  return safeEqual(env, m[2], await hmac(env, "session:" + exp));
}

async function checkReadKey(request, env, ctx) {
  const auth = request.headers.get("Authorization") || "";
  const m = auth.match(/^Bearer\s+(nwk_[A-Za-z0-9_-]{20,})$/);
  if (!m) return false;
  const hash = await sha256Hex(m[1]);
  const row = await env.DB.prepare("SELECT id FROM read_keys WHERE key_hash = ?").bind(hash).first();
  if (!row) return false;
  ctx.waitUntil(env.DB.prepare("UPDATE read_keys SET last_used_at = ? WHERE id = ?").bind(now(), row.id).run());
  return true;
}

// ---------------------------------------------------------------------------
// Pairing a screen with a short code
//
// The screen makes its own read key and sends only its hash. The key works once someone
// signed in to the admin page enters the code shown on the screen.

async function startPairing(request, env) {
  const { key_hash: hash } = await readJson(request);
  if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) throw new HttpError(400, "Invalid pairing request.");
  // Anyone can call this, so expired codes are cleared and the number waiting is capped.
  await env.DB.prepare("DELETE FROM pairings WHERE expires_at <= ? OR key_hash = ?").bind(now(), hash).run();
  const { n } = await env.DB.prepare("SELECT COUNT(*) AS n FROM pairings").first();
  if (n >= MAX_PENDING_PAIRINGS) throw new HttpError(429, "Too many screens are waiting to pair. Try again in 10 minutes.");
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
    const { meta } = await env.DB.prepare("INSERT OR IGNORE INTO pairings (code, key_hash, expires_at) VALUES (?, ?, ?)")
      .bind(code, hash, now() + PAIRING_SECONDS).run();
    if (meta.changes) return json({ code, expires_in: PAIRING_SECONDS });
  }
  throw new HttpError(503, "Couldn't make a code. Try again.");
}

async function approvePairing(request, env) {
  const body = await readJson(request);
  const code = String(body.code || "").replace(/\D/g, "");
  const name = String(body.name || "").trim().slice(0, 40) || "Display";
  const row = await env.DB.prepare("SELECT key_hash FROM pairings WHERE code = ? AND expires_at > ?").bind(code, now()).first();
  if (!row) throw new HttpError(404, "That code isn't right or has expired. Check the code on the screen.");
  await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO read_keys (id, name, key_hash, created_at) VALUES (?, ?, ?, ?)")
      .bind(crypto.randomUUID(), name, row.key_hash, now()),
    env.DB.prepare("DELETE FROM pairings WHERE code = ?").bind(code),
  ]);
  return json({ ok: true, name });
}

// ---------------------------------------------------------------------------
// SimpleFIN

async function connect(request, env) {
  const body = await readJson(request);
  const input = String(body.token || "").trim();
  if (!input) throw new HttpError(400, "Paste a setup token or an access URL.");
  const accessUrl = input.startsWith("https://") ? input : await claimSetupToken(input, env);
  splitAccessUrl(accessUrl, env); // validate
  await setSetting(env, "access_url", await encrypt(env, accessUrl));
  const result = await syncSimplefin(env);
  return json(result, result.ok ? 200 : 502);
}

async function claimSetupToken(token, env) {
  let claimUrl;
  try { claimUrl = atob(token).trim(); } catch { throw new HttpError(400, "That doesn't look like a setup token."); }
  let host = "";
  try { host = new URL(claimUrl).hostname; } catch {}
  const insecureOk = env.ALLOW_INSECURE_SIMPLEFIN === "1";
  if (!insecureOk && (!claimUrl.startsWith("https://") || !(host === "simplefin.org" || host.endsWith(".simplefin.org")))) {
    throw new HttpError(400, "The setup token doesn't point to SimpleFIN.");
  }
  const res = await fetch(claimUrl, { method: "POST" });
  if (res.status === 403) throw new HttpError(400, "SimpleFIN refused this token. It may already have been used; if you didn't use it, disable it in SimpleFIN Bridge.");
  if (!res.ok) throw new HttpError(502, `SimpleFIN returned ${res.status} when claiming the token.`);
  return (await res.text()).trim();
}

function splitAccessUrl(accessUrl, env) {
  let u;
  try { u = new URL(accessUrl); } catch { throw new HttpError(400, "That access URL isn't valid."); }
  const insecureOk = env.ALLOW_INSECURE_SIMPLEFIN === "1";
  if ((u.protocol !== "https:" && !insecureOk) || !u.username) {
    throw new HttpError(400, "That access URL isn't valid. It should look like https://user:pass@…/simplefin");
  }
  const auth = "Basic " + btoa(decodeURIComponent(u.username) + ":" + decodeURIComponent(u.password));
  u.username = ""; u.password = "";
  return { base: u.toString().replace(/\/$/, ""), auth };
}

async function getAccessUrl(env) {
  const stored = await getSetting(env, "access_url");
  if (stored) return decrypt(env, stored);
  return env.SIMPLEFIN_ACCESS_URL || null;
}

/** Pulls balances once. Records the outcome; never throws for SimpleFIN problems. */
async function syncSimplefin(env) {
  const accessUrl = await getAccessUrl(env);
  if (!accessUrl) {
    await snapshot(env);
    return { ok: false, message: "SimpleFIN isn't connected yet." };
  }
  await setSetting(env, "last_sync_attempt", String(now()));
  let message;
  try {
    const { base, auth } = splitAccessUrl(accessUrl, env);
    // Posted transactions come in the same request, for the spending challenge.
    const res = await fetch(`${base}/accounts?version=2&start-date=${await transactionsStart(env)}`, {
      headers: { Authorization: auth, Accept: "application/json" },
    });
    if (res.status === 403) throw new Error("SimpleFIN rejected the access URL. Reconnect with a new setup token.");
    if (!res.ok) throw new Error(`SimpleFIN returned ${res.status}.`);
    const data = await res.json();
    const { accounts, errors } = parseSimplefin(data);

    const t = now();
    const stmts = accounts.map((a) => env.DB.prepare(
      `INSERT INTO accounts (id, name, org, currency, balance_cents, balance_date, seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, org = excluded.org, currency = excluded.currency,
         balance_cents = excluded.balance_cents, balance_date = excluded.balance_date, seen_at = excluded.seen_at`,
    ).bind(a.id, a.name, a.org, a.currency, a.cents, a.balanceDate, t));
    if (stmts.length) await env.DB.batch(stmts);
    // A problem with transactions shouldn't stop balances from updating.
    await saveTransactions(env, data).catch((e) => console.error("saving transactions", e));

    await setSetting(env, "last_sync_ok", String(t));
    await setSetting(env, "last_errors", JSON.stringify(errors));
    await env.DB.prepare("DELETE FROM settings WHERE key = 'last_error'").run();
    message = `Synced ${accounts.length} accounts.` + (errors.length ? " SimpleFIN says: " + errors.join(" ") : "");
    await logSync(env, true, message);
    await snapshot(env);
    return { ok: true, message };
  } catch (e) {
    message = e instanceof HttpError || e instanceof Error ? e.message : String(e);
    await setSetting(env, "last_error", message);
    await logSync(env, false, message);
    await snapshot(env);
    return { ok: false, message };
  }
}

/** Accepts SimpleFIN protocol v2 (connections + conn_id) and v1 (account.org). */
export function parseSimplefin(data) {
  const conns = Object.fromEntries((data.connections || []).map((c) => [c.conn_id, c.name]));
  const accounts = [];
  for (const a of data.accounts || []) {
    const cents = toCents(a.balance);
    if (a.id == null || cents == null) continue;
    accounts.push({
      id: String(a.id),
      name: String(a.name || "Account").slice(0, 120),
      org: String((a.org && (a.org.name || a.org.domain)) || conns[a.conn_id] || "").slice(0, 120),
      currency: String(a.currency || BASE_CURRENCY).slice(0, 80),
      cents,
      balanceDate: Number(a["balance-date"]) || 0,
    });
  }
  const errors = [
    ...(data.errors || []).map(String),
    ...(data.errlist || []).map((e) => (e && (e.msg || e.code)) || String(e)),
  // Skip SimpleFIN's warning that the first transaction fetch spans more than 45 days: the data still comes back.
  ].filter((e) => e && !/exceeds recommended range/i.test(e));
  return { accounts, errors };
}

async function logSync(env, ok, message) {
  await env.DB.batch([
    env.DB.prepare("INSERT INTO sync_log (at, ok, message) VALUES (?, ?, ?)").bind(now(), ok ? 1 : 0, message.slice(0, 500)),
    env.DB.prepare("DELETE FROM sync_log WHERE at < ?").bind(now() - 30 * DAY),
  ]);
}

// ---------------------------------------------------------------------------
// Debts with automatic payments
//
// What's owed is the sum of a debt's events. Payments that have come due are posted
// whenever the total is worked out, which is at least every 2 hours.

const FREQUENCIES = ["weekly", "biweekly", "monthly"];
const MAX_CENTS = 1e14;

async function postDuePayments(env) {
  const today = localDay(env);
  const { results: due } = await env.DB.prepare(
    "SELECT * FROM debts WHERE payment_cents IS NOT NULL AND next_day <= ?",
  ).bind(today).all();
  for (const d of due) {
    const stmts = [];
    for (let day = d.next_day; day <= today;) {
      const next = nextPaymentDay(day, d.frequency, d.month_day);
      // Both check next_day, so two requests at once can't post the same payment twice.
      stmts.push(
        env.DB.prepare(
          `INSERT INTO debt_events (debt_id, day, kind, change_cents, created_at)
           SELECT d.id, d.next_day, 'scheduled', -MIN(d.payment_cents, o.owed), ?
           FROM debts d, (SELECT COALESCE(SUM(change_cents), 0) AS owed FROM debt_events WHERE debt_id = ?) o
           WHERE d.id = ? AND d.next_day = ? AND o.owed > 0`,
        ).bind(now(), d.id, d.id, day),
        env.DB.prepare("UPDATE debts SET next_day = ? WHERE id = ? AND next_day = ?").bind(next, d.id, day),
      );
      day = next;
    }
    await env.DB.batch(stmts);
  }
}

async function loadDebts(env) {
  await postDuePayments(env);
  const { results } = await env.DB.prepare(
    `SELECT d.*, (SELECT COALESCE(SUM(change_cents), 0) FROM debt_events WHERE debt_id = d.id) AS owed_cents
     FROM debts d ORDER BY d.created_at`,
  ).all();
  return results;
}

async function getDebt(env, id) {
  const debt = (await loadDebts(env)).find((d) => d.id === id);
  if (!debt) throw new HttpError(404, "That debt no longer exists.");
  return debt;
}

/** The same name in both lists would most likely count one debt twice. */
async function checkNotDebt(env, name) {
  if (await env.DB.prepare("SELECT 1 FROM debts WHERE lower(name) = lower(?)").bind(name).first()) {
    throw new HttpError(409, `"${name}" is already in the Debts tab. Change it there so it isn't counted twice.`);
  }
}

async function checkDebtName(env, name, id = "") {
  if (await env.DB.prepare("SELECT 1 FROM debts WHERE lower(name) = lower(?) AND id <> ?").bind(name, id).first()) {
    throw new HttpError(409, `You already have a debt named "${name}".`);
  }
  if (await env.DB.prepare("SELECT 1 FROM manual_entries WHERE lower(name) = lower(?)").bind(name).first()) {
    throw new HttpError(409, `"${name}" is already in the Manual tab. Remove it there first so it isn't counted twice.`);
  }
}

/** The name and payment schedule. `old` is the debt being edited, if any. */
function parseDebt(body, env, old) {
  const name = String(body.name || "").trim().slice(0, 60);
  if (!name) throw new HttpError(400, "Give the debt a name.");
  const rate = parseRate(body.rate, old);
  const none = { name, rate, payment: null, frequency: null, nextDay: null, monthDay: null };
  if (String(body.payment ?? "").trim() === "") return none;
  const payment = toCents(body.payment);
  if (payment == null || payment < 0 || payment > MAX_CENTS) {
    throw new HttpError(400, "Enter the payment as a number, like 250, or leave it empty.");
  }
  if (payment === 0) return none;
  if (!FREQUENCIES.includes(body.frequency)) throw new HttpError(400, "Choose how often you pay.");
  const nextDay = String(body.next_day || "");
  if (!isDay(nextDay)) {
    throw new HttpError(400, "Choose the date of the next payment.");
  }
  if (nextDay < localDay(env)) throw new HttpError(400, "The next payment can't be in the past.");
  // An unchanged date keeps its day of the month: the 31st may be showing as Feb 28.
  const monthDay = old && old.next_day === nextDay && old.frequency === body.frequency ? old.month_day : Number(nextDay.slice(8));
  return { name, rate, payment, frequency: body.frequency, nextDay, monthDay };
}

/** Yearly interest in percent, or null. Left as it was if the page didn't send one. */
function parseRate(value, old) {
  if (value === undefined) return old?.rate ?? null;
  const text = String(value ?? "").replace("%", "").trim();
  if (text === "") return null;
  const rate = Number(text);
  if (!(rate >= 0 && rate <= 100)) throw new HttpError(400, "Enter the yearly interest as a percentage from 0 to 100, like 6.5, or leave it empty.");
  return rate;
}

function parseOwed(value) {
  const cents = toCents(value);
  if (cents == null || cents < 0 || cents > MAX_CENTS) throw new HttpError(400, "Enter what you owe as a positive number, like 5400.");
  return cents;
}

async function addDebt(request, env) {
  const body = await readJson(request);
  const d = parseDebt(body, env);
  const owed = parseOwed(body.balance);
  await checkDebtName(env, d.name);
  const id = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO debts (id, name, payment_cents, frequency, next_day, month_day, rate, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(id, d.name, d.payment, d.frequency, d.nextDay, d.monthDay, d.rate, now()),
    env.DB.prepare("INSERT INTO debt_events (debt_id, day, kind, change_cents, created_at) VALUES (?, ?, 'start', ?, ?)")
      .bind(id, localDay(env), owed, now()),
  ]);
  await snapshot(env);
  return json({ ok: true, id });
}

async function editDebt(request, env, id) {
  const body = await readJson(request);
  const d = parseDebt(body, env, await getDebt(env, id));
  await checkDebtName(env, d.name, id);
  await env.DB.prepare("UPDATE debts SET name = ?, payment_cents = ?, frequency = ?, next_day = ?, month_day = ?, rate = ? WHERE id = ?")
    .bind(d.name, d.payment, d.frequency, d.nextDay, d.monthDay, d.rate, id).run();
  await snapshot(env);
  return json({ ok: true });
}

/** A change outside the schedule: an extra payment, an added charge, or the exact balance. */
async function addDebtEvent(request, env, id) {
  const body = await readJson(request);
  const { owed_cents: owed } = await getDebt(env, id);
  const note = String(body.note || "").trim().slice(0, 120);
  let change;
  if (body.kind === "set") {
    change = parseOwed(body.amount) - owed;
  } else if (body.kind === "payment" || body.kind === "charge") {
    const cents = toCents(body.amount);
    if (cents == null || cents <= 0 || cents > MAX_CENTS) throw new HttpError(400, "Enter the amount as a positive number, like 500.");
    if (body.kind === "payment" && cents > owed) throw new HttpError(400, "That payment is more than you owe.");
    change = body.kind === "payment" ? -cents : cents;
  } else {
    throw new HttpError(400, "Choose what changed.");
  }
  await env.DB.prepare("INSERT INTO debt_events (debt_id, day, kind, change_cents, note, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(id, localDay(env), body.kind, change, note, now()).run();
  await snapshot(env);
  return json({ ok: true });
}

/** An exact balance already includes everything before it, so only later events can be undone. */
function canUndo(event, events) {
  const base = Math.max(...events.filter((e) => e.kind === "start" || e.kind === "set").map((e) => e.id));
  return event.kind !== "start" && event.id >= base;
}

async function undoDebtEvent(env, id, eventId) {
  const { owed_cents: owed } = await getDebt(env, id);
  const { results: events } = await env.DB.prepare("SELECT * FROM debt_events WHERE debt_id = ?").bind(id).all();
  const event = events.find((e) => e.id === eventId);
  if (!event) throw new HttpError(404, "That change no longer exists.");
  if (!canUndo(event, events)) throw new HttpError(400, "That change can't be undone. Set the exact balance instead.");
  if (owed - event.change_cents < 0) throw new HttpError(400, "Undoing that would put the balance below zero. Set the exact balance instead.");
  await env.DB.prepare("DELETE FROM debt_events WHERE id = ?").bind(eventId).run();
  await snapshot(env);
  return json({ ok: true });
}

// ---------------------------------------------------------------------------
// Totals, history and the summary used by the monitor and widget

function isForeign(a) {
  // SimpleFIN uses an ISO code, or a URL for custom currencies (crypto held as units, etc).
  return a.currency.toUpperCase() !== BASE_CURRENCY;
}

function accountValue(a) {
  if (a.excluded || isForeign(a)) return 0;
  return a.flipped ? -a.balance_cents : a.balance_cents;
}

async function currentTotal(env) {
  const { results: accounts } = await env.DB.prepare("SELECT * FROM accounts").all();
  const { results: manual } = await env.DB.prepare("SELECT * FROM manual_entries ORDER BY created_at").all();
  const debts = await loadDebts(env);
  const total = accounts.reduce((s, a) => s + accountValue(a), 0) + manual.reduce((s, m) => s + m.amount_cents, 0)
    - debts.reduce((s, d) => s + d.owed_cents, 0);
  return { total, accounts, manual, debts };
}

function localDay(env, date = new Date()) {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: env.TIMEZONE || "UTC", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(date);
}

async function snapshot(env) {
  const { total } = await currentTotal(env);
  const day = localDay(env);
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO snapshots (day, total_cents, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(day) DO UPDATE SET total_cents = excluded.total_cents, updated_at = excluded.updated_at`,
    ).bind(day, total, now()),
    // SQLite needs the WHERE, or it reads ON CONFLICT as part of a join.
    env.DB.prepare(
      `INSERT INTO balance_history (item_id, day, balance_cents)
       SELECT id, ?1, balance_cents FROM accounts UNION ALL SELECT id, ?1, amount_cents FROM manual_entries WHERE true
       ON CONFLICT(item_id, day) DO UPDATE SET balance_cents = excluded.balance_cents`,
    ).bind(day),
  ]);
}

/** What was owed at the end of each day, from `from` (or the debt's first day) to today. */
export function debtTrend(events, from, today) {
  if (!events.length) return [];
  const first = events.reduce((min, e) => (e.day < min ? e.day : min), today);
  const trend = [];
  for (let day = first > from ? first : from; day <= today; day = shiftDay(day, 1)) {
    trend.push([day, events.reduce((s, e) => (e.day <= day ? s + e.change_cents : s), 0)]);
  }
  return trend;
}

// Every saved day for the large graphs, as [day, cents]. Like the small ones, each ends on the
// current amount, so a graph always agrees with the number it was opened from.

async function totalHistory(env) {
  const current = await currentTotal(env);
  const today = localDay(env);
  const { results } = await env.DB.prepare("SELECT day, total_cents FROM snapshots WHERE day < ? ORDER BY day").bind(today).all();
  return {
    points: [...results.map((r) => [r.day, r.total_cents]), [today, current.total]],
    split: await splitHistory(env, current, today),
    goal: await getGoal(env, ""),
  };
}

/** What you own and what you owe now, both as positive amounts. */
function ownAndOwe({ accounts, manual, debts }) {
  const values = [...accounts.map(accountValue), ...manual.map((m) => m.amount_cents), ...debts.map((d) => -d.owed_cents)];
  return {
    own: values.reduce((s, v) => s + Math.max(v, 0), 0),
    owe: values.reduce((s, v) => s + Math.max(-v, 0), 0),
  };
}

/**
 * The same for each day with saved balances, as [day, own, owe]. Counts the accounts in the total now, so a
 * day can differ from the net worth saved then if something was excluded or removed since.
 */
async function splitHistory(env, current, today) {
  const { results: days } = await env.DB.prepare(
    `SELECT day, SUM(MAX(value, 0)) AS own, SUM(MAX(-value, 0)) AS owe FROM (
       SELECT h.day, CASE WHEN a.flipped THEN -h.balance_cents ELSE h.balance_cents END AS value
       FROM balance_history h JOIN accounts a ON a.id = h.item_id WHERE NOT a.excluded AND upper(a.currency) = ?1
       UNION ALL SELECT h.day, h.balance_cents FROM balance_history h JOIN manual_entries m ON m.id = h.item_id
     ) WHERE day < ?2 GROUP BY day ORDER BY day`,
  ).bind(BASE_CURRENCY, today).all();
  const owedOn = new Map();
  if (days.length) {
    const { results: events } = await env.DB.prepare("SELECT debt_id, day, change_cents FROM debt_events").all();
    for (const mine of Map.groupBy(events, (e) => e.debt_id).values()) {
      for (const [day, cents] of debtTrend(mine, days[0].day, today)) owedOn.set(day, (owedOn.get(day) || 0) + cents);
    }
  }
  const { own, owe } = ownAndOwe(current);
  return [...days.map((d) => [d.day, d.own, d.owe + (owedOn.get(d.day) || 0)]), [today, own, owe]];
}

const getGoal = (env, id) => env.DB.prepare("SELECT target_cents, day FROM goals WHERE item_id = ?").bind(id).first();

async function setGoal(request, env, id) {
  const body = await readJson(request);
  const target = toCents(body.amount);
  if (target == null || Math.abs(target) > MAX_CENTS) throw new HttpError(400, "Enter the goal as a number, like 10000.");
  const day = String(body.day || "") || null;
  if (day && !isDay(day)) throw new HttpError(400, "Choose a valid date, or leave it empty.");
  if (day && day <= localDay(env)) throw new HttpError(400, "Choose a date after today, or leave it empty.");
  if (id && !(await env.DB.prepare("SELECT 1 FROM accounts WHERE id = ?1 UNION ALL SELECT 1 FROM manual_entries WHERE id = ?1").bind(id).first())) {
    throw new HttpError(404, "That item no longer exists.");
  }
  await env.DB.prepare(
    `INSERT INTO goals (item_id, target_cents, day) VALUES (?, ?, ?)
     ON CONFLICT(item_id) DO UPDATE SET target_cents = excluded.target_cents, day = excluded.day`,
  ).bind(id, target, day).run();
  return json({ goal: { target_cents: target, day } });
}

/** One account, manual entry or debt, with the sign it is stored with. A debt comes with its payment plan and changes. */
async function itemHistory(env, id) {
  const { accounts, manual, debts } = await currentTotal(env);
  const today = localDay(env);
  const debt = debts.find((d) => d.id === id);
  if (debt) {
    const { results } = await env.DB.prepare("SELECT day, kind, change_cents, note FROM debt_events WHERE debt_id = ? ORDER BY id").bind(id).all();
    const { payment_cents, frequency, next_day, month_day, rate } = debt;
    return {
      points: debtTrend(results, "", today),
      debt: { payment_cents, frequency, next_day, month_day, rate },
      events: results.filter((e) => ["payment", "charge", "set"].includes(e.kind) && e.change_cents),
    };
  }
  const item = accounts.find((a) => a.id === id) || manual.find((e) => e.id === id);
  if (!item) throw new HttpError(404, "That item no longer exists.");
  const { results } = await env.DB.prepare(
    "SELECT day, balance_cents FROM balance_history WHERE item_id = ? AND day < ? ORDER BY day",
  ).bind(id, today).all();
  return {
    points: [...results.map((r) => [r.day, r.balance_cents]), [today, item.balance_cents ?? item.amount_cents]],
    goal: await getGoal(env, id),
  };
}

async function summary(env) {
  const { total, accounts, manual, debts } = await currentTotal(env);
  const today = localDay(env);
  const before = async (day) =>
    env.DB.prepare("SELECT day, total_cents FROM snapshots WHERE day < ? ORDER BY day DESC LIMIT 1").bind(day).first();
  const yesterday = await before(today);
  const monthAgo = await before(shiftDay(today, -29));
  const { results: history } = await env.DB.prepare(
    "SELECT day, total_cents FROM snapshots WHERE day >= ? ORDER BY day",
  ).bind(shiftDay(today, -89)).all();

  const settings = await allSettings(env);
  const warnings = [];
  const connected = !!settings.access_url || !!env.SIMPLEFIN_ACCESS_URL;
  if (!connected && !settings.plaid_access_token) warnings.push("No bank is connected. Connect one in the Integrations tab.");
  if (settings.plaid_access_token && settings.plaid_last_error) warnings.push(settings.plaid_last_error);
  if (settings.last_error) warnings.push(settings.last_error);
  for (const e of JSON.parse(settings.last_errors || "[]")) warnings.push(e);
  const lastOk = Number(settings.last_sync_ok) || 0;
  if (connected && lastOk && now() - lastOk > 12 * 3600) warnings.push("Balances haven't synced in over 12 hours.");
  const stale = accounts.filter((a) => !a.excluded && a.balance_date && now() - a.balance_date > STALE_AFTER_SECONDS);
  if (stale.length) warnings.push(`${stale.length} account${stale.length > 1 ? "s" : ""} not updated by the bank in 3+ days: ${stale.map((a) => a.name).join(", ")}`);
  const foreign = accounts.filter((a) => !a.excluded && isForeign(a));
  if (foreign.length) warnings.push(`Left out of the total (not ${BASE_CURRENCY}): ${foreign.map((a) => a.name).join(", ")}`);

  const { own, owe } = ownAndOwe({ accounts, manual, debts });

  return {
    currency: BASE_CURRENCY,
    total_cents: total,
    assets_cents: own,
    liabilities_cents: -owe || 0,
    change_today_cents: yesterday ? total - yesterday.total_cents : null,
    change_30d_cents: monthAgo ? total - monthAgo.total_cents : null,
    last_sync_ok: lastOk || null,
    warnings,
    history: history.map((h) => [h.day, h.total_cents]),
    generated_at: now(),
  };
}

async function adminState(env) {
  const { accounts, manual, debts } = await currentTotal(env);
  const { results: events } = await env.DB.prepare("SELECT * FROM debt_events ORDER BY id DESC").all();
  const { results: keys } = await env.DB.prepare("SELECT id, name, created_at, last_used_at FROM read_keys ORDER BY created_at").all();
  const { results: log } = await env.DB.prepare("SELECT at, ok, message FROM sync_log ORDER BY at DESC LIMIT 10").all();
  const settings = await allSettings(env);
  const today = localDay(env);
  const trendStart = shiftDay(today, 1 - TREND_DAYS);
  const { results: past } = await env.DB.prepare(
    "SELECT item_id, day, balance_cents FROM balance_history WHERE day >= ? AND day < ? ORDER BY day",
  ).bind(trendStart, today).all();
  const pastById = Map.groupBy(past, (p) => p.item_id);
  // Ends on the current balance, so the graph always agrees with the amount beside it.
  const trend = (id, cents) => [...(pastById.get(id) || []).map((p) => [p.day, p.balance_cents]), [today, cents]];
  return {
    summary: await summary(env),
    connected: !!settings.access_url || !!env.SIMPLEFIN_ACCESS_URL,
    connected_via_secret: !settings.access_url && !!env.SIMPLEFIN_ACCESS_URL,
    plaid: await plaidStatus(env),
    accounts: accounts.map((a) => ({
      id: a.id, name: a.name, org: a.org, currency: a.currency, balance_cents: a.balance_cents,
      balance_date: a.balance_date, excluded: !!a.excluded, flipped: !!a.flipped, foreign: isForeign(a),
      trend: trend(a.id, a.balance_cents),
    })),
    manual: manual.map((m) => ({ id: m.id, name: m.name, amount_cents: m.amount_cents, trend: trend(m.id, m.amount_cents) })),
    debts: debts.map((d) => {
      const mine = events.filter((e) => e.debt_id === d.id);
      return {
        id: d.id, name: d.name, owed_cents: d.owed_cents, payment_cents: d.payment_cents,
        frequency: d.frequency, next_day: d.next_day, rate: d.rate, trend: debtTrend(mine, trendStart, today),
        events: mine.slice(0, 24).map((e) => ({
          id: e.id, day: e.day, kind: e.kind, change_cents: e.change_cents, note: e.note, can_undo: canUndo(e, mine),
        })),
      };
    }),
    today,
    keys,
    log,
  };
}

// ---------------------------------------------------------------------------
// Helpers

const now = () => Math.floor(Date.now() / 1000);

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });
}

async function readJson(request) {
  if (!(request.headers.get("Content-Type") || "").includes("application/json")) {
    throw new HttpError(415, "Expected JSON.");
  }
  try { return (await request.json()) || {}; } catch { throw new HttpError(400, "Invalid JSON."); }
}

/** A real date as YYYY-MM-DD. */
const isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) && shiftDay(v, 0) === v;

function toCents(v) {
  const n = Number(String(v ?? "").replace(/[$,\s]/g, ""));
  return Number.isFinite(n) && String(v ?? "").trim() !== "" ? Math.round(n * 100) : null;
}

function parseManual(body) {
  const name = String(body.name || "").trim().slice(0, 60);
  const cents = toCents(body.amount);
  if (!name) throw new HttpError(400, "Give the entry a name.");
  if (cents == null || Math.abs(cents) > MAX_CENTS) throw new HttpError(400, "Enter a number for the amount, like 250 or -1200.");
  return { name, cents };
}

async function getSetting(env, key) {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first();
  return row ? row.value : null;
}
async function setSetting(env, key, value) {
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(key, value).run();
}
async function allSettings(env) {
  const { results } = await env.DB.prepare("SELECT key, value FROM settings").all();
  return Object.fromEntries(results.map((r) => [r.key, r.value]));
}

const enc = new TextEncoder();

function b64url(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function unb64url(s) {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function sha256Hex(s) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmacKey(env) {
  return crypto.subtle.importKey("raw", enc.encode(env.APP_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}
async function hmac(env, msg) {
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(env), enc.encode(msg))));
}
/** Compares two strings in constant time by comparing their HMACs. */
async function safeEqual(env, a, b) {
  const [x, y] = await Promise.all([hmac(env, "cmp:" + a), hmac(env, "cmp:" + b)]);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.min(x.length, y.length); i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

async function aesKey(env) {
  const raw = await crypto.subtle.digest("SHA-256", enc.encode("networth-access-url:" + env.APP_SECRET));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}
async function encrypt(env, plain) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(env), enc.encode(plain)));
  return b64url(iv) + "." + b64url(ct);
}
async function decrypt(env, stored, what) {
  try {
    const [iv, ct] = stored.split(".");
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64url(iv) }, await aesKey(env), unb64url(ct));
    return new TextDecoder().decode(pt);
  } catch {
    throw new HttpError(500, what
      ? `Couldn't decrypt ${what}. Was APP_SECRET changed? Pair again.`
      : "Couldn't decrypt the stored SimpleFIN connection. Was APP_SECRET changed? Reconnect SimpleFIN.");
  }
}

// For the spending challenge (challenge.js) and Plaid (plaid.js).
export {
  HttpError, json, readJson, now, localDay, encrypt, decrypt, sha256Hex, b64url, unb64url,
  getSetting, setSetting, accountValue, isForeign, isDay, logSync, currentTotal,
};
