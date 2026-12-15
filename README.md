# Net Worth Tracker

A self-hosted net worth tracker. It pulls bank and card balances from SimpleFIN, lets you add anything else by hand, and shows your net worth and its history in a dashboard. Each person runs their own copy with their own SimpleFIN account; nothing is shared between installs.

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

Everything the dashboard does goes through a JSON API under `/api` (interactive docs at `/api/docs`). All endpoints except `/api/health` and `/api/auth/*` need a signed-in session.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/auth/me` · POST `/api/auth/setup` · `/login` · `/logout` · `/logout-everywhere` | Setup and sign-in |
| GET/POST | `/api/auth/security` · `/password` · `/totp/begin` · `/totp/confirm` · `/totp/disable` | Password and authenticator |
| GET/POST | `/api/accounts` | List / create (optional `initial_balance`) |
| GET/PATCH/DELETE | `/api/accounts/{id}` | Read / edit / permanently delete |
| GET/POST | `/api/accounts/{id}/balances` | Balance history / record a balance |
| DELETE | `/api/accounts/{id}/balances/{snapshot_id}` | Remove a wrong entry |
| GET | `/api/networth?at=...` | Current (or past) net worth with breakdown |
| GET | `/api/networth/history?days=90` or `?all=true` | Daily series |
| GET | `/api/connections` | Linked providers, status, errors |
| POST | `/api/connections/simplefin` | Claim a setup token and sync |
| POST | `/api/connections/sync?force=` · `/api/connections/{id}/sync` | Sync now |
| DELETE | `/api/connections/{id}` | Forget credential, archive its accounts |
| GET | `/api/sync/status` · `/api/sync/runs` | Scheduler state, sync log |
| POST | `/api/sync/test-alert` | Test notification |

## Development

```powershell
uv run pytest
```

- `app/models.py`: tables
- `app/services/`: net worth, sync, type guessing, staleness, alerts
- `app/providers/`: data sources (`simplefin.py`); new sources go here
- `app/auth.py`, `app/security.py`: sign-in, sessions, headers
- `app/scheduler.py`: background jobs
- `app/static/`: the dashboard (plain HTML/CSS/JS, no build step)

## License

MIT. See [LICENSE](LICENSE).
