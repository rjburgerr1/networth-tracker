# Net Worth Tracker

A self-hosted net worth tracker. It pulls bank and card balances from SimpleFIN, lets you add anything else by hand, and shows your net worth and its history in a dashboard. Each person runs their own copy with their own SimpleFIN account; nothing is shared between installs.

Prefer not to keep a computer running? [`cloudflare-worker/`](cloudflare-worker/README.md) is a separate serverless version that runs on Cloudflare's free plan and drives a wall display.

## First-time setup

```powershell
uv sync
uv run uvicorn app.main:app
```

1. The server's console prints a **setup code** (it changes on every restart until setup is done).
2. Open http://127.0.0.1:8000, enter the code, and choose a password (at least 12 characters). Only someone who can see the server's console can do this, so a fresh install can't be claimed by anyone else.
3. On **Settings**, turn on authenticator-app codes (recommended).
4. On **Connections**, paste your SimpleFIN setup token.

On first start the app also creates an **encryption key** in `data/secret.key`, which protects your stored bank connections. **Back that file up somewhere other than your database backups**; without it you'd have to reconnect your banks. To keep the key out of the data folder entirely, set `NETWORTH_SECRET_KEY` instead (generate one with `uv run python -m app.cli genkey`).

Optional settings go in a `.env` file; see `.env.example`. Run **one** server process (one uvicorn worker); extra processes would each run the sync scheduler.

## Connecting banks (SimpleFIN)

1. Sign up at https://beta-bridge.simplefin.org and link your banks there.
2. Create a **setup token** for this app.
3. In the dashboard, go to **Connections**, paste the token and press Connect. The token works only once: the server exchanges it for an access credential, which is stored encrypted and never shown again. Don't paste the token anywhere else.
4. On **Accounts**, check the account types. SimpleFIN doesn't report types, so they're guessed from names; fix any that are wrong. Syncs never undo your edits.

If SimpleFIN says a token was already used and you didn't use it, disable it in SimpleFIN Bridge: someone else may have claimed it. When you remove a connection, also revoke it in SimpleFIN Bridge.

- **New institutions:** link them in SimpleFIN Bridge; the next sync adds their accounts automatically (one SimpleFIN connection covers every bank linked there). Press **Sync now** to see them right away, then check their types on **Accounts**.

## Federal student loans

SimpleFIN can't reach StudentAid.gov, so loans come in from a file instead. Sign in at studentaid.gov, choose **Download My Aid Data** on your aid summary, then on **Accounts** press **Import student loans** and pick the file. You see what will change before anything is saved, and can keep one account with the total or one per loan. Repeat whenever you want fresh numbers; re-importing updates the same accounts.

The file also holds your name, address and part of your SSN (inside each loan's Award ID). The app reads only loan balances, types, statuses and servicers, keeps the Award ID only as a one-way hash, and doesn't store the file.

## Android widget

A home-screen widget that shows your net worth, today's and 30-day change, and a warning when a bank connection needs attention. It updates every 30 minutes, and when you tap its refresh icon.

1. **Make the server reachable from your phone.** By default it only listens on this computer. Easiest and safest: install [Tailscale](https://tailscale.com) on the computer and phone and start the server with `uv run uvicorn app.main:app --host 0.0.0.0`; the phone then uses `http://<computer-name>:8000`. On home Wi-Fi only, the computer's network address works too (`http://192.168.x.x:8000`; allow port 8000 through the firewall for private networks only). Don't expose plain http to the internet: put it behind https if you do.
2. **Install the app.** Download `networth-widget.apk` from this repo's Releases (or the latest *Android widget APK* run under Actions), or build it: open `android/` in Android Studio, or run `./gradlew assembleRelease` there. Android will ask you to allow installs from your browser or file manager.
3. **Pair it.** In the dashboard, open **Settings → Phone widget → Pair a phone**, enter the address from step 1, and scan the QR code with the phone's camera. Confirm in the app.
4. **Add the widget:** long-press the home screen → Widgets → Net Worth. Resize it wider or taller for more detail.

Each phone gets its own **read-only key**: it can read the totals and nothing else (not accounts, not settings, not your bank connections). Remove a phone under Settings to cut it off. The app can also hide amounts on the widget for when others can see your screen.

## Wall display

A full-screen page for a monitor on your wall: net worth in large type, today's and 30-day change, a 90-day chart, and a warning when a bank connection needs attention. It refreshes every 5 minutes, keeps the screen awake where the browser allows, and shifts slightly every few minutes so nothing burns in.

1. Make the server reachable from the device that drives the screen (same as step 1 for the Android widget).
2. In the dashboard, open **Settings → Phones and wall displays → Add a wall display** and copy the link. If the display reaches the server at a different address, change the start of the link to that address.
3. Open the link on the display device: an old Android tablet (Chrome, *Add to Home screen*, "stay awake while charging" in developer options), a Fire TV or Chromecast with a browser or kiosk app, or a Raspberry Pi running `chromium --kiosk --noerrdialogs <link>`.

Like a phone, each display gets its own read-only key that sees only the totals; remove it under Settings to cut it off. The key is in the link's `#` part, which browsers never send to the server; the page saves it and removes it from the address bar.

## How it behaves

- **Money:** stored as integer cents. **Liabilities are positive amounts owed** (a $500 card balance shows as 500 owed). Net worth = assets − liabilities.
- **History:** each balance has a date; the latest one at or before a moment counts. Record past balances on an account to fill in history. Archive closed accounts rather than deleting them, to keep their history.
- **Other currencies** are listed but left out of totals until currency conversion is added.
- **Automatic sync:** shortly after startup, then every 6 hours (`NETWORTH_SYNC_INTERVAL_HOURS`). "Sync now" on the Connections page forces one.
- **Stale accounts:** synced accounts the bank hasn't refreshed in 3 days are flagged. Manual accounts never are.
- **Phone alerts:** install the ntfy app, subscribe to a long random topic, set `NETWORTH_ALERT_URL=https://ntfy.sh/<topic>`, and use "Send test alert". You're told once when a connection breaks and once when it recovers. Alerts never include balances.
- **Database upgrades:** new columns are added automatically on startup.

## Security

- Sign-in: password (argon2id) plus optional authenticator codes. Codes can't be reused. After 5 failures in 15 minutes, sign-in is locked for 15 minutes.
- Sessions: random token in an HttpOnly, Secure, SameSite=Strict cookie; only its hash is stored. Sessions expire after 30 days, or 7 days unused. Changing the password signs everyone out.
- First-run setup needs the one-time code from the server console (wrong guesses count toward the lockout). After that, setup is closed for good. Password and authenticator changes from the web require your current password (and code).
- Every page is served by this app with a strict Content-Security-Policy: no CDNs, no third-party scripts. API responses are never cached.
- Secure cookies work on `https://` and `http://localhost`. If you reach the app over plain http from another machine, set `NETWORTH_COOKIE_SECURE=false`, or better, put it behind HTTPS (e.g. `tailscale serve`).

Command-line helpers (run on the server; useful if you're locked out, e.g. a lost phone):

```powershell
uv run python -m app.cli set-password
uv run python -m app.cli setup-totp
uv run python -m app.cli disable-totp
uv run python -m app.cli logout-all
```

## Trying it with demo data

`scripts/seed_demo.py` fills a **separate** database with made-up accounts and 6 months of history (see the top of the file).

## API

Everything the dashboard does goes through a JSON API under `/api` (interactive docs at `/api/docs`). All endpoints except `/api/health`, `/api/auth/*`, `/api/widget/summary` and `/api/widget/history` need a signed-in session.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/auth/me` · POST `/api/auth/setup` · `/login` · `/logout` · `/logout-everywhere` | Setup and sign-in |
| GET/POST | `/api/auth/security` · `/password` · `/totp/begin` · `/totp/confirm` · `/totp/disable` | Password and authenticator |
| GET/POST | `/api/accounts` | List / create (optional `initial_balance`) |
| GET/PATCH/DELETE | `/api/accounts/{id}` | Read / edit / permanently delete |
| GET/POST | `/api/accounts/{id}/balances` | Balance history / record a balance |
| DELETE | `/api/accounts/{id}/balances/{snapshot_id}` | Remove a wrong entry |
| GET | `/api/networth?at=...` | Current (or past) net worth with breakdown |
| GET | `/api/networth/history` · `/history/accounts` with `?days=90` or `?all=true`, optional `&tz=America/Chicago` | Daily series (days follow `tz`, default UTC) |
| GET | `/api/connections` | Linked providers, status, errors |
| POST | `/api/connections/simplefin` | Claim a setup token and sync |
| POST | `/api/connections/sync?force=` · `/api/connections/{id}/sync` | Sync now |
| DELETE | `/api/connections/{id}` | Forget credential, archive its accounts |
| GET | `/api/sync/status` · `/api/sync/runs` | Scheduler state, sync log |
| POST | `/api/sync/test-alert` | Test notification |
| GET/POST | `/api/widget/tokens` · DELETE `/api/widget/tokens/{id}` | Paired phones: list / pair (returns key + QR once) / remove |
| POST | `/api/import/studentaid` | Preview (`apply: false`) or import a Download My Aid Data file |
| GET | `/api/widget/summary` | Totals for the widget. Uses `Authorization: Bearer nwt_...`, not a session |
| GET | `/api/widget/history?days=90`, optional `&tz=` | Daily totals for the wall display's chart (days follow the display's time zone). Same `nwt_` key |

## Development

```powershell
uv run pytest
```

GitHub Actions runs the tests on every push to `main` and every pull request (`.github/workflows/tests.yml`).

- `app/models.py`: tables
- `app/services/`: net worth, sync, type guessing, staleness, alerts
- `app/providers/`: data sources (`simplefin.py`); new sources go here
- `app/auth.py`, `app/security.py`: sign-in, sessions, headers
- `app/scheduler.py`: background jobs
- `app/static/`: the dashboard (plain HTML/CSS/JS, no build step)
- `android/`: the widget app (Kotlin, Jetpack Glance, WorkManager). `.github/workflows/android.yml` builds the APK; push a `widget-v*` tag to attach it to a release. To sign releases with your own key (so updates install over the old version), add repository secrets `NW_KEYSTORE_BASE64`, `NW_KEYSTORE_PASSWORD`, `NW_KEY_ALIAS`, `NW_KEY_PASSWORD`.

## License

MIT. See [LICENSE](LICENSE).
