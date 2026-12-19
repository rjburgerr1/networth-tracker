// Net worth Worker: syncs SimpleFIN on a schedule, keeps daily history in D1, and serves
// the admin page, the wall monitor and the Android widget.
//
// Secrets (npx wrangler secret put NAME):
//   ADMIN_PASSWORD        password for the admin page
//   APP_SECRET            long random string; signs sessions and encrypts the SimpleFIN access URL
//   SIMPLEFIN_ACCESS_URL  optional; otherwise connect from the admin page

const DAY = 86400;
const SESSION_SECONDS = 30 * DAY;
const STALE_AFTER_SECONDS = 3 * DAY;
const MIN_MANUAL_SYNC_SECONDS = 15 * 60;
const LOCKOUT_WINDOW_SECONDS = 15 * 60;
const LOCKOUT_MAX_FAILURES = 5;
const PAIRING_SECONDS = 10 * 60;
const MAX_PENDING_PAIRINGS = 20;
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
    ctx.waitUntil(currentWeather(env).catch((e) => console.error("scheduled weather", e)));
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

  // Everything below needs the admin session.
  if (!(await isAdmin(request, env))) throw new HttpError(401, "Please sign in.");

  if (path === "/api/state" && method === "GET") return json(await adminState(env));
  if (path === "/api/connect" && method === "POST") return connect(request, env);
  if (path === "/api/connect" && method === "DELETE") {
    await env.DB.prepare("DELETE FROM settings WHERE key IN ('access_url', 'last_errors', 'last_error')").run();
    return json({ ok: true });
  }
  if (path === "/api/location" && method === "POST") {
    const { query } = await readJson(request);
    const place = await geocode(env, String(query || "").trim());
    await setSetting(env, "location", JSON.stringify(place));
    await env.DB.prepare("DELETE FROM settings WHERE key = 'weather'").run();
    return json({ ok: true, location: place, weather: await currentWeather(env) });
  }
  if (path === "/api/location" && method === "DELETE") {
    await env.DB.prepare("DELETE FROM settings WHERE key IN ('location', 'weather')").run();
    return json({ ok: true });
  }
  if (path === "/api/sync" && method === "POST") {
    const last = Number(await getSetting(env, "last_sync_attempt")) || 0;
    if (now() - last < MIN_MANUAL_SYNC_SECONDS) {
      throw new HttpError(429, "Synced less than 15 minutes ago. SimpleFIN asks apps to check at most 24 times a day.");
    }
    const result = await syncSimplefin(env);
    return json(result, result.ok ? 200 : 502);
  }

  let m;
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
    await env.DB.prepare("DELETE FROM accounts WHERE id = ?").bind(decodeURIComponent(m[1])).run();
    await snapshot(env);
    return json({ ok: true });
  }

  if (path === "/api/manual" && method === "POST") {
    const { name, cents } = parseManual(await readJson(request));
    await env.DB.prepare("INSERT INTO manual_entries (id, name, amount_cents, created_at) VALUES (?, ?, ?, ?)")
      .bind(crypto.randomUUID(), name, cents, now()).run();
    await snapshot(env);
    return json({ ok: true });
  }
  if ((m = path.match(/^\/api\/manual\/([^/]+)$/)) && method === "PATCH") {
    const { name, cents } = parseManual(await readJson(request));
    await env.DB.prepare("UPDATE manual_entries SET name = ?, amount_cents = ? WHERE id = ?").bind(name, cents, m[1]).run();
    await snapshot(env);
    return json({ ok: true });
  }
  if ((m = path.match(/^\/api\/manual\/([^/]+)$/)) && method === "DELETE") {
    await env.DB.prepare("DELETE FROM manual_entries WHERE id = ?").bind(m[1]).run();
    await snapshot(env);
    return json({ ok: true });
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
    const res = await fetch(`${base}/accounts?balances-only=1&version=2`, {
      headers: { Authorization: auth, Accept: "application/json" },
    });
    if (res.status === 403) throw new Error("SimpleFIN rejected the access URL. Reconnect with a new setup token.");
    if (!res.ok) throw new Error(`SimpleFIN returned ${res.status}.`);
    const { accounts, errors } = parseSimplefin(await res.json());

    const t = now();
    const stmts = accounts.map((a) => env.DB.prepare(
      `INSERT INTO accounts (id, name, org, currency, balance_cents, balance_date, seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, org = excluded.org, currency = excluded.currency,
         balance_cents = excluded.balance_cents, balance_date = excluded.balance_date, seen_at = excluded.seen_at`,
    ).bind(a.id, a.name, a.org, a.currency, a.cents, a.balanceDate, t));
    if (stmts.length) await env.DB.batch(stmts);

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
  ].filter(Boolean);
  return { accounts, errors };
}

async function logSync(env, ok, message) {
  await env.DB.batch([
    env.DB.prepare("INSERT INTO sync_log (at, ok, message) VALUES (?, ?, ?)").bind(now(), ok ? 1 : 0, message.slice(0, 500)),
    env.DB.prepare("DELETE FROM sync_log WHERE at < ?").bind(now() - 30 * DAY),
  ]);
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
  const total = accounts.reduce((s, a) => s + accountValue(a), 0) + manual.reduce((s, m) => s + m.amount_cents, 0);
  return { total, accounts, manual };
}

function localDay(env, date = new Date()) {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: env.TIMEZONE || "UTC", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(date);
}

function shiftDay(day, delta) {
  const d = new Date(day + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

async function snapshot(env) {
  const { total } = await currentTotal(env);
  await env.DB.prepare(
    `INSERT INTO snapshots (day, total_cents, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(day) DO UPDATE SET total_cents = excluded.total_cents, updated_at = excluded.updated_at`,
  ).bind(localDay(env), total, now()).run();
}

async function summary(env) {
  const { total, accounts, manual } = await currentTotal(env);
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
  if (!connected) warnings.push("SimpleFIN isn't connected.");
  if (settings.last_error) warnings.push(settings.last_error);
  for (const e of JSON.parse(settings.last_errors || "[]")) warnings.push(e);
  const lastOk = Number(settings.last_sync_ok) || 0;
  if (connected && lastOk && now() - lastOk > 12 * 3600) warnings.push("Balances haven't synced in over 12 hours.");
  const stale = accounts.filter((a) => !a.excluded && a.balance_date && now() - a.balance_date > STALE_AFTER_SECONDS);
  if (stale.length) warnings.push(`${stale.length} account${stale.length > 1 ? "s" : ""} not updated by the bank in 3+ days: ${stale.map((a) => a.name).join(", ")}`);
  const foreign = accounts.filter((a) => !a.excluded && isForeign(a));
  if (foreign.length) warnings.push(`Left out of the total (not ${BASE_CURRENCY}): ${foreign.map((a) => a.name).join(", ")}`);

  const assets = accounts.reduce((s, a) => s + Math.max(accountValue(a), 0), 0) + manual.reduce((s, m) => s + Math.max(m.amount_cents, 0), 0);
  const liabilities = accounts.reduce((s, a) => s + Math.min(accountValue(a), 0), 0) + manual.reduce((s, m) => s + Math.min(m.amount_cents, 0), 0);

  return {
    currency: BASE_CURRENCY,
    total_cents: total,
    assets_cents: assets,
    liabilities_cents: liabilities,
    change_today_cents: yesterday ? total - yesterday.total_cents : null,
    change_30d_cents: monthAgo ? total - monthAgo.total_cents : null,
    last_sync_ok: lastOk || null,
    warnings,
    history: history.map((h) => [h.day, h.total_cents]),
    weather: await currentWeather(env).catch(() => null),
    generated_at: now(),
  };
}

async function adminState(env) {
  const { accounts, manual } = await currentTotal(env);
  const { results: keys } = await env.DB.prepare("SELECT id, name, created_at, last_used_at FROM read_keys ORDER BY created_at").all();
  const { results: log } = await env.DB.prepare("SELECT at, ok, message FROM sync_log ORDER BY at DESC LIMIT 10").all();
  const settings = await allSettings(env);
  return {
    summary: await summary(env),
    connected: !!settings.access_url || !!env.SIMPLEFIN_ACCESS_URL,
    connected_via_secret: !settings.access_url && !!env.SIMPLEFIN_ACCESS_URL,
    accounts: accounts.map((a) => ({
      id: a.id, name: a.name, org: a.org, currency: a.currency, balance_cents: a.balance_cents,
      balance_date: a.balance_date, excluded: !!a.excluded, flipped: !!a.flipped, foreign: isForeign(a),
    })),
    manual: manual.map((m) => ({ id: m.id, name: m.name, amount_cents: m.amount_cents })),
    keys,
    log,
    location: settings.location ? JSON.parse(settings.location) : null,
  };
}


// ---------------------------------------------------------------------------
// Weather: colors the big number. Uses Open-Meteo (free, no API key).

const WEATHER_TTL_SECONDS = 15 * 60;

async function geocode(env, query) {
  if (!query) throw new HttpError(400, "Enter a city or ZIP code.");
  const base = env.GEOCODE_API_BASE || "https://geocoding-api.open-meteo.com";
  const zip = /^\d{5}$/.test(query);
  // Open-Meteo matches place names best; "Chicago, IL" -> search "Chicago" and prefer state IL.
  const [name, region] = zip ? [query, ""] : query.split(",").map((x) => x.trim());
  const u = `${base}/v1/search?count=10&language=en&format=json&name=${encodeURIComponent(name)}` + (zip ? "&countryCode=US" : "");
  const res = await fetch(u);
  if (!res.ok) throw new HttpError(502, `The weather service returned ${res.status}.`);
  const results = (await res.json()).results || [];
  if (!results.length) throw new HttpError(404, `Couldn't find "${query}". Try "City, ST" or a 5-digit ZIP.`);
  const want = (region || "").toLowerCase();
  const pick = (want && results.find((r) =>
    [r.admin1, r.country_code, r.country].some((v) => v && (v.toLowerCase() === want || STATE_ABBR[want] === v)))) || results[0];
  return {
    name: [pick.name, pick.admin1, pick.country_code !== "US" ? pick.country : ""].filter(Boolean).join(", "),
    lat: pick.latitude,
    lon: pick.longitude,
  };
}

async function currentWeather(env) {
  const loc = await getSetting(env, "location");
  if (!loc) return null;
  const place = JSON.parse(loc);
  const cached = JSON.parse((await getSetting(env, "weather")) || "null");
  if (cached && now() - cached.at < WEATHER_TTL_SECONDS) return weatherView(place, cached);

  const base = env.WEATHER_API_BASE || "https://api.open-meteo.com";
  const u = `${base}/v1/forecast?latitude=${place.lat}&longitude=${place.lon}` +
    "&current=temperature_2m,weather_code,is_day&temperature_unit=fahrenheit&timezone=auto";
  try {
    const res = await fetch(u);
    if (!res.ok) throw new Error(String(res.status));
    const c = (await res.json()).current;
    const w = { at: now(), temp_f: Math.round(c.temperature_2m), code: c.weather_code, is_day: !!c.is_day };
    await setSetting(env, "weather", JSON.stringify(w));
    return weatherView(place, w);
  } catch (e) {
    console.error("weather", e);
    return cached ? weatherView(place, cached) : null; // keep the last colors if the service hiccups
  }
}

export function weatherView(place, w) {
  const condition = describeWeather(w.code, w.is_day);
  return {
    place: place.name,
    temp_f: w.temp_f,
    condition: condition.label,
    colors: [tempColor(w.temp_f), condition.color],
    updated_at: w.at,
  };
}

/** Cold is icy blue, mild is pale gold, hot is orange to red. */
export function tempColor(f) {
  const stops = [[10, [147, 197, 253]], [32, [103, 232, 249]], [50, [167, 243, 208]], [65, [253, 230, 138]],
    [78, [251, 191, 36]], [90, [249, 115, 22]], [102, [239, 68, 68]]];
  if (f <= stops[0][0]) return hex(stops[0][1]);
  for (let i = 1; i < stops.length; i++) {
    const [t1, c1] = stops[i - 1], [t2, c2] = stops[i];
    if (f <= t2) {
      const k = (f - t1) / (t2 - t1);
      return hex(c1.map((v, j) => Math.round(v + (c2[j] - v) * k)));
    }
  }
  return hex(stops[stops.length - 1][1]);
}
const hex = (rgb) => "#" + rgb.map((v) => v.toString(16).padStart(2, "0")).join("");

/** WMO weather codes, as Open-Meteo reports them. */
export function describeWeather(code, isDay) {
  if (code === 0 || code === 1) return isDay ? { label: "Sunny", color: "#fde047" } : { label: "Clear", color: "#a78bfa" };
  if (code === 2) return isDay ? { label: "Partly cloudy", color: "#fef3c7" } : { label: "Partly cloudy", color: "#c4b5fd" };
  if (code === 3) return { label: "Cloudy", color: "#cbd5e1" };
  if (code === 45 || code === 48) return { label: "Fog", color: "#e5e7eb" };
  if (code >= 51 && code <= 57) return { label: "Drizzle", color: "#7dd3fc" };
  if ((code >= 61 && code <= 67) || (code >= 80 && code <= 82)) return { label: "Rain", color: "#38bdf8" };
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return { label: "Snow", color: "#f8fafc" };
  if (code >= 95) return { label: "Thunderstorms", color: "#c084fc" };
  return { label: "", color: "#e7e5e4" };
}

const STATE_ABBR = Object.fromEntries(Object.entries({
  AL: "Alabama", AK: "Alaska", AZ: "Arizona", AR: "Arkansas", CA: "California", CO: "Colorado", CT: "Connecticut",
  DE: "Delaware", FL: "Florida", GA: "Georgia", HI: "Hawaii", ID: "Idaho", IL: "Illinois", IN: "Indiana", IA: "Iowa",
  KS: "Kansas", KY: "Kentucky", LA: "Louisiana", ME: "Maine", MD: "Maryland", MA: "Massachusetts", MI: "Michigan",
  MN: "Minnesota", MS: "Mississippi", MO: "Missouri", MT: "Montana", NE: "Nebraska", NV: "Nevada", NH: "New Hampshire",
  NJ: "New Jersey", NM: "New Mexico", NY: "New York", NC: "North Carolina", ND: "North Dakota", OH: "Ohio",
  OK: "Oklahoma", OR: "Oregon", PA: "Pennsylvania", RI: "Rhode Island", SC: "South Carolina", SD: "South Dakota",
  TN: "Tennessee", TX: "Texas", UT: "Utah", VT: "Vermont", VA: "Virginia", WA: "Washington", WV: "West Virginia",
  WI: "Wisconsin", WY: "Wyoming", DC: "District of Columbia",
}).map(([k, v]) => [k.toLowerCase(), v]));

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

function toCents(v) {
  const n = Number(String(v ?? "").replace(/[$,\s]/g, ""));
  return Number.isFinite(n) && String(v ?? "").trim() !== "" ? Math.round(n * 100) : null;
}

function parseManual(body) {
  const name = String(body.name || "").trim().slice(0, 60);
  const cents = toCents(body.amount);
  if (!name) throw new HttpError(400, "Give the entry a name.");
  if (cents == null || Math.abs(cents) > 1e14) throw new HttpError(400, "Enter a number for the amount, like 250 or -1200.");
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
async function decrypt(env, stored) {
  try {
    const [iv, ct] = stored.split(".");
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64url(iv) }, await aesKey(env), unb64url(ct));
    return new TextDecoder().decode(pt);
  } catch {
    throw new HttpError(500, "Couldn't decrypt the stored SimpleFIN connection. Was APP_SECRET changed? Reconnect SimpleFIN.");
  }
}
