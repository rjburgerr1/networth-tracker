# Net Worth: wall monitor + Android widget

One number, your net worth, on a screen on your wall and on your phone's home screen. It's built from:

- **SimpleFIN Bridge** balances (bank, credit cards, brokerage, Coinbase, anything SimpleFIN connects), and
- **manual debits and credits** you add yourself (a car, a loan, cash, money a friend owes you).

It runs on your own free **Cloudflare Worker**. Nothing is shared with anyone else, and each person who sets it up has their own copy and their own SimpleFIN account.

| Part | What it does |
|---|---|
| `worker/` | The Cloudflare Worker. Every 2 hours it pulls balances from SimpleFIN and saves a daily snapshot in a D1 database. It serves the **admin page** (password protected), the **wall display** page, and a small read-only API for the phone. |
| `android/` | Android app + "Net Worth" home screen widget: total, today's change, 30-day change, and a warning when something needs attention. |
| `.github/workflows/android.yml` | Builds the APK on every push to `main` and publishes it as a release. |

## What you see

- **Total**, **change since yesterday**, **change over 30 days**, and a 90-day chart (wall display).
- A **small trend graph** beside each account, manual entry and debt on the admin page, covering up to 90 days. Green means the change helped your net worth, red means it hurt, and gray means no change. The wall display's chart uses green and red the same way. Accounts and manual entries build theirs from daily balances, starting the day you install the version that has it.
- A **large graph** of everything saved so far, opened by selecting a small graph or the net worth total on the admin page. Hover, drag or use the arrow keys to see the balance on a day; Pick a range (1M to 1Y, year to date, all, or your own dates) to see its change, high, low and average. **Daily balances** lists every day in the range.
- **Projections** of 3 months to 5 years on the large graph, drawn as a dashed line. Debts follow their payment schedule and show a payoff date. Everything else continues the trend of its last 90 days, with a shaded likely range, once 30 days of balances are saved. These are estimates: a one-off jump, such as adding an account, affects the trend until it is 90 days old.
- **Goals and what-ifs** under the large graph. Set a target for your net worth, an account or a manual entry, with an optional date, and see when you'd reach it or how much more a month it takes. Try an extra payment on a debt, or a monthly change on anything else, and compare the two lines. Goals are saved on your Worker; what-ifs aren't saved and change nothing.
- **Compare and export** on the large graph. Overlay up to three other items in dollars or as % change; on the net worth graph you can also add what you own and what you owe. On a debt, circles mark extra payments, charges and corrections. **Download CSV** saves the days in the range, with a column for each compared item.
- **Warnings** when a bank connection needs you to sign in again, when SimpleFIN hasn't synced in 12 hours, or when the bank hasn't updated an account in 3+ days.
- Accounts that aren't in US dollars (for example crypto that SimpleFIN reports in coins) are **listed but left out of the total**, so they never get added as if they were dollars.

## Set it up from GitHub (no installs)

The **Deploy Cloudflare Worker** workflow deploys on every push that changes `worker/`. It creates the D1 database on the first run.

1. In Cloudflare, create an API token: **My Profile → API Tokens → Create Token → "Edit Cloudflare Workers"** template, then **add a permission: Account → D1 → Edit**. Copy the token. Your **Account ID** is on the Workers & Pages overview page.
2. In this repo: **Settings → Secrets and variables → Actions → New repository secret**, and add:
   - `CLOUDFLARE_API_TOKEN`: the token
   - `CLOUDFLARE_ACCOUNT_ID`: your account id
   - `ADMIN_PASSWORD`: a long password for the admin page
   - `APP_SECRET`: a random string of 32+ characters (for example from a password manager). Don't change it later: it encrypts your stored SimpleFIN connection.
3. **Actions → Deploy Cloudflare Worker → Run workflow**. When it finishes, the "Deploy" step prints your address, like `https://networth.<you>.workers.dev`.
4. Change `TIMEZONE` in `worker/wrangler.jsonc` if you're not on Central time.

Then continue with step 4 of the section below (sign in and paste your SimpleFIN setup token).

## Set it up from your computer (about 15 minutes)

You need a free [Cloudflare account](https://dash.cloudflare.com/sign-up), [Node.js 20+](https://nodejs.org), and a [SimpleFIN Bridge](https://beta-bridge.simplefin.org) account with your institutions linked.

```sh
git clone <this repo> && cd <repo>/worker
npm install
npx wrangler login                      # opens the browser to sign in to Cloudflare
npx wrangler d1 create networth         # prints a database_id
```

1. Open `worker/wrangler.jsonc`, paste the `database_id`, and check `TIMEZONE` (default `America/Chicago`). It decides when "today" starts.
2. Set two secrets. Each command asks you to type the value:
   ```sh
   npx wrangler secret put ADMIN_PASSWORD   # a long password for the admin page
   npx wrangler secret put APP_SECRET       # paste the output of: openssl rand -base64 32
   ```
   Keep `APP_SECRET` unchanged after this: it encrypts your stored SimpleFIN connection.
3. Deploy:
   ```sh
   npm run deploy
   ```
   It prints your address, like `https://networth.<you>.workers.dev`.
4. Open that address, sign in, and in the **SimpleFIN** tab paste a **setup token** from SimpleFIN Bridge. The first sync runs right away.
5. Add any manual debits and credits in the **Manual** tab, and debts you pay on a schedule in the **Debts** tab.

To update later: `git pull` and `npm run deploy` again (new database changes are applied automatically).

## Debts with automatic payments

For a debt SimpleFIN can't see, such as an IRS payment plan, open the **Debts** tab and enter what you owe, your automatic payment, how often you pay (weekly, every 2 weeks or monthly) and the next payment date. Each payment comes off the balance on its date, and stops at zero.

**Record change** is for anything outside the schedule: an extra payment, an added charge, or the exact balance from your latest statement. **History** lists every change, and recent ones can be undone (for example a payment that didn't go through).

This only tracks payments; it never makes them. Interest isn't added to what you owe, so set the exact balance now and then. Do that after your latest payment shows up in the lender's balance, or that payment won't be counted. If you enter a debt's yearly interest, only its projection uses it.

## Student loans (Nelnet)

SimpleFIN doesn't cover Nelnet's federal loan site, so `scripts/nelnet_login.py` reads your balance there and saves it as a manual entry named **Nelnet student loans**. It runs on your computer, not in the Worker, and needs Chrome and [uv](https://docs.astral.sh/uv/).

1. Copy `.env.example` to `.env` and fill in your Nelnet login, your Worker's address and your admin password. Git ignores `.env`, but it's plain text, so keep it on a computer only you use.
2. Run `uv run --script scripts/nelnet_login.py` whenever you want a fresh balance. If Nelnet asks for a security code, enter it in the window.

It **accepts Nelnet's [federal notice and terms](https://nelnet.studentaid.gov/account/agreements) for you**, so read them first. Nothing is saved if the loan groups don't add up to Nelnet's total, or if the total moved by more than 20% and $1,000 (`--force` accepts that). Keep the entry's name, or the next run adds a second one.

## IRS balance

`scripts/irs_balance.py` saves what you owe the IRS as a manual entry named **IRS balance**. If you have a debt with that name in the **Debts** tab, it corrects that balance instead and keeps your payment schedule. It also runs on your computer and needs Chrome, uv, and your Worker's address and admin password in `.env` (the Nelnet lines can stay empty).

1. Run `uv run --script scripts/irs_balance.py` whenever you want a fresh balance, such as after a payment.
2. The script signs in to Login.gov with the `IRS_EMAIL` and `IRS_PASSWORD` from `.env`, and you do the security code. Leave both empty to sign in yourself. That login can open other government accounts too, so only keep it in `.env` on a computer only you use.
3. The first time, pick the total you owe from the dollar amounts on the page. Later runs use the amount with the same label.

`--pick` lets you choose the amount again.

ID.me won't work here, because it blocks browsers controlled by a script. If that's what you use for the IRS, set up Login.gov on the [IRS sign-in page](https://sa.www4.irs.gov/ola/) first.

As with Nelnet, a change of more than 20% and $1,000 needs `--force`. Keep the entry's name, or the next run adds a second one. The IRS adds interest and penalties over time, so the saved number slowly falls behind until you run it again.

## Spending challenge with a friend

If a friend runs this app too, the **Challenge** tab pairs your two Workers so you can see who spent less each day.

- **Spending** is money out of your checking and credit card accounts, minus refunds on a card. Moves between your own accounts (a card payment, a transfer to savings) are matched by amount within 4 days and don't count, and neither do deposits. Choose which accounts count, and count or skip any transaction, in the tab. Transactions come from SimpleFIN with each sync (60 days the first time). Pending ones wait until they post, so the last 3 days can still change and aren't scored yet.
- **Scoring:** each day's spending as a percent of your usual day (your average over the 30 days before), so different budgets compete fairly. Lower wins. If you both share dollars, either of you can compare dollars instead.
- **Pairing:** one of you selects **Create invite** and sends it (it works once, for 24 hours); the other pastes it and selects **Pair with invite**. Both of you need this version deployed. **Unpair** stops it on both sides.
- **What your friend sees:** only the daily percent, plus the dollars you spend each day if you tick that. Never your accounts, transactions, balances or net worth. Each Worker reads the other's every 2 hours, or when you select **Refresh**.

## Put it on a wall monitor

Pair the screen. There is no key to copy:

- **Signed in to the admin page on that device?** Press **Open wall display**. Sign out of the admin page afterwards if other people use the device; the display keeps working.
- **Otherwise**, open `https://networth.<you>.workers.dev/display` on it. It shows a 6-digit code that works for 10 minutes. On your computer or phone, enter the code in the admin page's **Devices** tab. Only enter a code you can see on your own screen.

The page goes full black with the number large, refreshes every 5 minutes, keeps the screen awake where the browser allows, and shifts slightly every few minutes so nothing burns in.

Good devices to drive the monitor, cheapest first:

- **An old Android tablet or phone** on a wall mount: open the page in Chrome, *Add to Home screen*, and turn on "stay awake while charging" in developer options.
- **A Fire TV Stick or Chromecast with Google TV** plugged into the monitor, with a browser app (Silk, or a kiosk app such as Fully Kiosk Browser).
- **A Raspberry Pi**: start Chromium with `chromium --kiosk --noerrdialogs https://networth.<you>.workers.dev/display`.

You can also pair with a link, under **Use a link or key instead** in the **Devices** tab. The key is in the link's `#` part, which browsers never send to servers; the page saves it and removes it from the address bar.

## Put it on your phone

1. Install the app from this repo's [latest release](../../releases/latest) (download `networth.apk` on the phone and allow your browser to install apps when asked).
2. Open the admin page on the phone, open **Use a link or key instead** in the **Devices** tab, create a key for the phone and tap **tap to pair**. The app opens and asks you to confirm your server's address.
3. If you use the admin page on another device, copy the **Android** line instead, paste it into the app and tap **Pair**.
4. Long-press the home screen → Widgets → **Net Worth**. Tap the widget to open the app, or the arrow to refresh. The app can hide amounts on the widget.

## Security

- The **SimpleFIN access URL** is stored in D1 encrypted with AES-GCM using a key derived from `APP_SECRET` (a Worker secret). It is never shown again and never sent anywhere except SimpleFIN. You can instead set it as the `SIMPLEFIN_ACCESS_URL` secret.
- The **admin page** needs `ADMIN_PASSWORD`. After 5 wrong tries in 15 minutes sign-in locks for 15 minutes. Sessions are signed, HttpOnly, Secure, SameSite=Strict cookies that last 30 days; changing `APP_SECRET` signs everyone out.
- **Displays and phones** get their own **read-only key**. It reads totals, changes, history and warnings, and nothing else: no account list, no settings, no SimpleFIN access. Only a hash is stored; remove a key to cut a device off.
- Pages are served with a strict Content-Security-Policy (no third-party scripts or CDNs).
- If you think the SimpleFIN access URL leaked, revoke it in SimpleFIN Bridge and connect again with a new token.

## Costs and limits

Cloudflare's free plan covers this comfortably (Workers, D1 and cron triggers). SimpleFIN asks apps to check at most 24 times a day: the Worker syncs 12 times a day, and **Sync now** is limited to once every 15 minutes.

## Optional: in-place app updates

Without signing secrets, CI builds a debug APK with a new key each time, so installing a newer build may need an uninstall first. To avoid that, create a key once and add it as repo secrets:

```sh
keytool -genkeypair -v -keystore networth.jks -alias networth -keyalg RSA -keysize 4096 -validity 10000
base64 -w0 networth.jks   # paste the output into a secret
```

Repo **Settings → Secrets and variables → Actions**: `SIGNING_KEYSTORE_BASE64`, `SIGNING_STORE_PASSWORD`, `SIGNING_KEY_ALIAS` (`networth`), `SIGNING_KEY_PASSWORD`. Keep `networth.jks` safe and never commit it.

## Developing locally

```sh
cd worker
cp .dev.vars.example .dev.vars    # set a test password and secret
npm run db:local
npm run dev                        # http://localhost:8787
```
