# Serverless version (Cloudflare Worker)

An alternative way to run Net Worth Tracker with no computer left on: a free Cloudflare Worker with a D1 database. It is a separate app from the Python server in the rest of this repo. The two don't share code or data, so pick one.

| | Python server (repo root) | Cloudflare Worker (this folder) |
|---|---|---|
| Runs on | Your computer, reached over Tailscale or your network | Cloudflare's free plan, at `https://networth.<you>.workers.dev` |
| Sign-in | Password + authenticator codes | Password |
| Accounts | Full account list, types, edits, past balances, student loans | SimpleFIN accounts + manual debits and credits |
| Screens | Dashboard, History page, Android widget | Admin page, full-screen wall display |
| Sync | Every 6 hours | Every 2 hours |

Ported from Parker's networth-widget project, where it runs today.

## What it shows

- **Total**, **change since yesterday**, **change over 30 days**, and a 90-day chart on the wall display.
- **Warnings** when a bank connection needs signing in again, when SimpleFIN hasn't synced in 12 hours, or when an account hasn't updated in 3+ days.
- Accounts not in US dollars (for example crypto that SimpleFIN reports in coins) are listed but left out of the total.

## Weather colors

In the admin page under **Weather colors**, enter your city (`Minneapolis, MN`) or ZIP. The big number on the wall display is then shaded by the local weather: icy blue when it's cold, through pale gold to orange and red as it gets hotter, blending into a second color for sun, clear night, clouds, fog, rain, snow or storms. Weather comes from [Open-Meteo](https://open-meteo.com) (free, no API key) and is checked at most every 15 minutes. `/api/summary` includes the two colors as `weather.colors`, for any other client. Turn it off to go back to plain white.

## Set it up from GitHub (no installs)

Do this in **your own copy of the repo** (a fork, or your own repository): the workflow deploys to whichever Cloudflare account the repo's secrets belong to, so two people can't each deploy their own Worker from one repo.

The **Deploy Cloudflare Worker** workflow (`.github/workflows/deploy-worker.yml`) deploys on every push to `main` that changes this folder. Until the secrets below exist it skips itself, so it doesn't affect the Python app. It creates the D1 database on the first run.

1. In Cloudflare, create an API token: **My Profile → API Tokens → Create Token → "Edit Cloudflare Workers"** template, then **add a permission: Account → D1 → Edit**. Your **Account ID** is on the Workers & Pages overview page.
2. In the repo: **Settings → Secrets and variables → Actions**, add `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `ADMIN_PASSWORD` (a long password for the admin page) and `APP_SECRET` (32+ random characters; never change it later, it encrypts your stored SimpleFIN connection).
3. **Actions → Deploy Cloudflare Worker → Run workflow**. The "Deploy" step prints your address.
4. If you're not on Central time, add a repository **variable** (same page, **Variables** tab) named `TIMEZONE`, e.g. `America/New_York`, and run the workflow again. It decides when "today" starts.
5. Open the address, sign in, and paste a **SimpleFIN setup token** under **SimpleFIN connection**. The first sync runs right away. Then add any manual debits and credits.

## Set it up from your computer

You need a free Cloudflare account, Node.js 20+, and a SimpleFIN Bridge account with your institutions linked.

```sh
cd cloudflare-worker
npm install
npx wrangler login
npx wrangler d1 create networth          # paste the printed database_id into wrangler.jsonc
npx wrangler secret put ADMIN_PASSWORD
npx wrangler secret put APP_SECRET        # e.g. the output of: openssl rand -base64 32
npm run deploy                            # not on Central time? npm run deploy -- --var TIMEZONE:America/New_York
```

To update later: pull and run `npm run deploy` again (database changes apply automatically).

## Put it on a wall monitor

1. In the admin page, under **Wall displays and phones**, create a key named after the screen.
2. Open the **wall display** link it shows on the device driving the monitor: an old Android tablet (Chrome, *Add to Home screen*, "stay awake while charging"), a Fire TV or Chromecast with a browser or kiosk app, or a Raspberry Pi with `chromium --kiosk --noerrdialogs <link>`.

The page refreshes every 5 minutes, keeps the screen awake where the browser allows, and shifts slightly every few minutes so nothing burns in. The key is in the link's `#` part, which browsers never send to servers.

The Android widget in this repo's `android/` folder talks to the Python server, not to the Worker. The admin page also shows the bare read key, for any other client you write against `/api/summary`.

## Security

- The SimpleFIN access URL is stored in D1 encrypted with AES-GCM using a key derived from `APP_SECRET`. You can instead set it as the `SIMPLEFIN_ACCESS_URL` secret.
- The admin page needs `ADMIN_PASSWORD`; 5 wrong tries in 15 minutes locks sign-in for 15 minutes. Sessions are signed HttpOnly, Secure, SameSite=Strict cookies.
- Each display gets its own read-only key (only a hash is stored) that can read totals, changes, history and warnings, nothing else.
- Strict Content-Security-Policy, no third-party scripts.

Cloudflare's free plan covers this. SimpleFIN asks for at most 24 checks a day: the Worker syncs 12 times a day, and **Sync now** is limited to once every 15 minutes.

## Developing locally

```sh
cd cloudflare-worker
cp .dev.vars.example .dev.vars    # set a test password and secret
npm install
npm run db:local
npm run dev                        # http://localhost:8787
```
