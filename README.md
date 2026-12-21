# Net Worth Tracker

Your net worth on a wall monitor and an Android home screen widget. Balances come from [SimpleFIN Bridge](https://beta-bridge.simplefin.org) plus manual entries you add. Everything runs on your own free Cloudflare Worker.

| Path | Purpose |
|---|---|
| `worker/` | Cloudflare Worker: syncs SimpleFIN every 2 hours, stores daily snapshots in D1, serves the admin page, wall display and read-only API. |
| `android/` | Android app and home screen widget. |
| `scripts/` | Local scripts that pull Nelnet and IRS balances. |
| `.github/workflows/` | Deploys the Worker and builds the APK on push to `main`. |

## Features

- Net worth total, daily and 30-day change, 90-day chart
- Per-item trend graphs; a large graph with ranges, stats, CSV export and comparisons
- Projections, debt payoff dates, goals and what-ifs
- Scheduled debts (e.g. IRS payment plans) with manual corrections and undo
- Warnings for stale syncs or connections that need re-auth
- Spending by category, side by side with a friend's Worker
- Non-USD accounts are listed but excluded from the total

## Setup

### Option A: GitHub Actions

1. Create a Cloudflare API token from the **Edit Cloudflare Workers** template, and add **Account → D1 → Edit**.
2. Add these repo secrets (**Settings → Secrets and variables → Actions**):

   | Secret | Value |
   |---|---|
   | `CLOUDFLARE_API_TOKEN` | The token |
   | `CLOUDFLARE_ACCOUNT_ID` | From the Workers & Pages overview |
   | `ADMIN_PASSWORD` | Admin page password |
   | `APP_SECRET` | Random string, 32+ chars. Never change it: it encrypts the SimpleFIN connection. |

3. Set `TIMEZONE` in `worker/wrangler.jsonc` (default `America/Chicago`).
4. Run **Actions → Deploy Cloudflare Worker**. The log prints your URL.

### Option B: Local

Requires Node.js 20+.

```sh
cd worker
npm install
npx wrangler login
npx wrangler d1 create networth          # paste database_id into wrangler.jsonc
npx wrangler secret put ADMIN_PASSWORD
npx wrangler secret put APP_SECRET       # openssl rand -base64 32
npm run deploy
```

Update later with `git pull && npm run deploy`. Migrations apply automatically.

### Connect

Open your Worker URL, sign in, and paste a SimpleFIN setup token in the **SimpleFIN** tab. Add manual entries in **Manual** and scheduled debts in **Debts**.

## Devices

**Wall display:** open `/display` on the device and enter the 6-digit code in the admin **Devices** tab, or press **Open wall display** from a signed-in admin page. Works with an old tablet, Fire TV / Chromecast browser, or a Raspberry Pi:

```sh
chromium --kiosk --noerrdialogs https://networth.<you>.workers.dev/display
```

**Android:** install `networth.apk` from the [latest release](../../releases/latest). In the admin **Devices** tab, create a key under **Use a link or key instead** and tap **tap to pair** on the phone (or paste the **Android** line into the app). Then add the **Net Worth** widget.

## Balance scripts

These run locally and need Chrome, [uv](https://docs.astral.sh/uv/), and a `.env` copied from `.env.example`. Keep `.env` on a private machine.

```sh
uv run --script scripts/nelnet_login.py   # saves "Nelnet student loans"
uv run --script scripts/irs_balance.py    # saves "IRS balance" (updates the debt if one has that name)
```

- Nelnet: accepts Nelnet's [federal terms](https://nelnet.studentaid.gov/account/agreements) on your behalf.
- IRS: signs in via Login.gov (ID.me is not supported). `--pick` re-selects the balance amount.
- Both refuse changes over 20% and $1,000 unless run with `--force`. Don't rename the entries.

## Spending challenge

Pair with a friend's Worker in the **Challenge** tab (invites work once, for 24 hours) and compare spending by category, side by side, for this or last week or month. Categories come from built-in merchant rules; changing a transaction's category applies to everything from that merchant. Transfers between your own accounts are excluded. Your friend sees each category's share of your spending, and dollar amounts only if you opt in. You can also choose, for each friend, to share your net worth and its daily trend (weekly beyond a year); they see it charted beside their own. Accounts and balances are never shared.

## Security

- SimpleFIN access URL is encrypted (AES-GCM) with a key derived from `APP_SECRET`.
- Admin sign-in locks for 15 minutes after 5 failures; sessions are HttpOnly, Secure, SameSite=Strict cookies.
- Displays and phones use hashed, revocable read-only keys that can't see accounts or settings.
- Strict CSP, no third-party scripts.
- If the access URL leaks, revoke it in SimpleFIN Bridge and reconnect.

## Limits

Fits Cloudflare's free plan. The Worker syncs 12 times a day; **Sync now** is limited to once per 15 minutes.

## Signed APK builds (optional)

Without signing secrets, each CI build uses a new key and updates may require uninstalling first.

```sh
keytool -genkeypair -v -keystore networth.jks -alias networth -keyalg RSA -keysize 4096 -validity 10000
base64 -w0 networth.jks
```

Add repo secrets `SIGNING_KEYSTORE_BASE64`, `SIGNING_STORE_PASSWORD`, `SIGNING_KEY_ALIAS` (`networth`), `SIGNING_KEY_PASSWORD`. Never commit the keystore.

## Local development

```sh
cd worker
cp .dev.vars.example .dev.vars
npm run db:local
npm run dev    # http://localhost:8787
```
