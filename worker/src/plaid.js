// Plaid proof of concept: connects one institution and saves its balances as accounts, beside SimpleFIN's.
//
// Secrets (.dev.vars, or npx wrangler secret put NAME):
//   PLAID_CLIENT_ID  from dashboard.plaid.com → Developers → Keys
//   PLAID_SECRET     the secret for PLAID_ENV, on the same page
//   PLAID_ENV        optional: "sandbox" (made-up banks, the default) or "production" (real banks)

import { HttpError, json, readJson, now, encrypt, decrypt, getSetting, setSetting, logSync } from "./index.js";

const PLAID_HOSTS = { sandbox: "https://sandbox.plaid.com", production: "https://production.plaid.com" };
const ID_PREFIX = "plaid:";
// Plaid reports what you owe on these as a positive balance; the total needs it negative.
const OWED_TYPES = ["credit", "loan"];

/** Handles /api/plaid/*. Returns null for other paths. The caller has checked the admin session. */
export async function plaidApi(request, env, path, method) {
  if (!path.startsWith("/api/plaid")) return null;

  if (path === "/api/plaid" && method === "GET") return json(await plaidStatus(env));

  checkKeys(env);

  // For Plaid Link in the browser.
  if (path === "/api/plaid/link-token" && method === "POST") {
    const data = await plaid(env, "/link/token/create", {
      client_name: "Net Worth",
      language: "en",
      country_codes: ["US"],
      user: { client_user_id: "owner" },
      products: ["transactions"],
    });
    return json({ link_token: data.link_token });
  }

  // After Link, the browser sends the short-lived public token.
  if (path === "/api/plaid/exchange" && method === "POST") {
    const body = await readJson(request);
    const publicToken = String(body.public_token || "");
    if (!new RegExp(`^public-${plaidEnv(env)}-[\\w-]+$`).test(publicToken)) {
      throw new HttpError(400, `That isn't a public token from Plaid's ${plaidEnv(env)} environment.`);
    }
    return json(await connectItem(env, publicToken, String(body.institution || "").slice(0, 120)));
  }

  // Skips Link: Plaid makes a test bank login itself. Handy for checking the Worker side alone.
  if (path === "/api/plaid/sandbox" && method === "POST") {
    if (plaidEnv(env) !== "sandbox") throw new HttpError(400, "The test bank is only in Sandbox. Use Plaid Link.");
    const institution = "ins_109508"; // First Platypus Bank, a Plaid test bank
    const { public_token } = await plaid(env, "/sandbox/public_token/create", {
      institution_id: institution,
      initial_products: ["transactions"],
    });
    return json(await connectItem(env, public_token, "First Platypus Bank"));
  }

  if (path === "/api/plaid/sync" && method === "POST") {
    const result = await syncPlaid(env);
    return json(result, result.ok ? 200 : 502);
  }

  if (path === "/api/plaid" && method === "DELETE") {
    const stored = await getSetting(env, "plaid_access_token");
    if (stored) {
      // Tell Plaid to forget the login too. If that fails, still disconnect here.
      await plaid(env, "/item/remove", { access_token: await decrypt(env, stored, "the Plaid connection") })
        .catch((e) => console.error("plaid item/remove", e));
    }
    const like = ID_PREFIX + "%";
    await env.DB.batch([
      env.DB.prepare("DELETE FROM settings WHERE key IN ('plaid_access_token', 'plaid_institution', 'plaid_env', 'plaid_last_sync', 'plaid_last_error')"),
      env.DB.prepare("DELETE FROM balance_history WHERE item_id LIKE ?").bind(like),
      env.DB.prepare("DELETE FROM goals WHERE item_id LIKE ?").bind(like),
      env.DB.prepare("DELETE FROM accounts WHERE id LIKE ?").bind(like),
    ]);
    return json({ ok: true });
  }

  throw new HttpError(404, "Not found.");
}

/** For the admin page. Never throws, so a bad PLAID_ENV can't break the page. */
export async function plaidStatus(env) {
  let name = null, error = null;
  try { name = plaidEnv(env); } catch (e) { error = e.message; }
  return {
    env: name,
    error,
    configured: !!(env.PLAID_CLIENT_ID && env.PLAID_SECRET),
    connected: !!(await getSetting(env, "plaid_access_token")),
    institution: await getSetting(env, "plaid_institution"),
    last_sync: Number(await getSetting(env, "plaid_last_sync")) || null,
  };
}

function checkKeys(env) {
  plaidEnv(env);
  if (!env.PLAID_CLIENT_ID || !env.PLAID_SECRET) {
    throw new HttpError(400, "Set the PLAID_CLIENT_ID and PLAID_SECRET secrets first.");
  }
}

/** "sandbox" or "production". A connection only works in the environment it was made in. */
function plaidEnv(env) {
  const name = String(env.PLAID_ENV || "sandbox").trim().toLowerCase();
  if (!PLAID_HOSTS[name]) throw new HttpError(500, 'PLAID_ENV must be "sandbox" or "production".');
  return name;
}

async function connectItem(env, publicToken, institution) {
  const { access_token } = await plaid(env, "/item/public_token/exchange", { public_token: publicToken });
  await setSetting(env, "plaid_access_token", await encrypt(env, access_token));
  await setSetting(env, "plaid_institution", institution || "Plaid");
  await setSetting(env, "plaid_env", plaidEnv(env));
  return syncPlaid(env);
}

/** Pulls balances once. Never throws for Plaid problems. Does nothing until an institution is connected. */
export async function syncPlaid(env) {
  const stored = await getSetting(env, "plaid_access_token");
  if (!stored || !env.PLAID_CLIENT_ID || !env.PLAID_SECRET) return { ok: false, skipped: true, message: "Plaid isn't connected." };
  try {
    const madeIn = (await getSetting(env, "plaid_env")) || "sandbox";
    if (madeIn !== plaidEnv(env)) {
      throw new Error(`The connection was made in ${madeIn}, but PLAID_ENV is ${plaidEnv(env)}. Disconnect and connect again.`);
    }
    // /accounts/get returns balances Plaid already has. /accounts/balance/get asks the bank live,
    // but is billed per call outside Sandbox.
    const data = await plaid(env, "/accounts/get", { access_token: await decrypt(env, stored, "the Plaid connection") });
    const org = (await getSetting(env, "plaid_institution")) || "Plaid";
    const accounts = parsePlaid(data, org);
    const t = now();
    const stmts = accounts.map((a) => env.DB.prepare(
      `INSERT INTO accounts (id, name, org, currency, balance_cents, balance_date, seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, org = excluded.org, currency = excluded.currency,
         balance_cents = excluded.balance_cents, balance_date = excluded.balance_date, seen_at = excluded.seen_at`,
    ).bind(a.id, a.name, a.org, a.currency, a.cents, t, t));
    if (stmts.length) await env.DB.batch(stmts);
    await setSetting(env, "plaid_last_sync", String(t));
    await env.DB.prepare("DELETE FROM settings WHERE key = 'plaid_last_error'").run();
    const message = `Plaid: synced ${accounts.length} accounts from ${org}.`;
    await logSync(env, true, message);
    return { ok: true, message };
  } catch (e) {
    const message = "Plaid: " + (e instanceof Error ? e.message : String(e));
    await setSetting(env, "plaid_last_error", message);
    await logSync(env, false, message);
    return { ok: false, message };
  }
}

export function parsePlaid(data, org) {
  const accounts = [];
  for (const a of data.accounts || []) {
    const b = a.balances || {};
    if (!a.account_id || typeof b.current !== "number") continue;
    const cents = Math.round(b.current * 100);
    accounts.push({
      id: ID_PREFIX + a.account_id,
      name: String(a.name || a.official_name || "Account").slice(0, 120) + (a.mask ? ` ••${a.mask}` : ""),
      org,
      currency: String(b.iso_currency_code || b.unofficial_currency_code || "USD").slice(0, 80),
      cents: OWED_TYPES.includes(a.type) ? -cents : cents,
    });
  }
  return accounts;
}

async function plaid(env, endpoint, body) {
  const res = await fetch(PLAID_HOSTS[plaidEnv(env)] + endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: env.PLAID_CLIENT_ID, secret: env.PLAID_SECRET, ...body }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    // Plaid's error_message is meant for developers; keep the code so it can be looked up.
    const code = data.error_code ? ` (${data.error_code})` : "";
    throw new HttpError(502, `${data.error_message || `Plaid returned ${res.status}.`}${code}`);
  }
  return data;
}
