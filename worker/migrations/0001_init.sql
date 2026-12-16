-- Money is stored as integer cents.
CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  org TEXT NOT NULL DEFAULT '',
  currency TEXT NOT NULL DEFAULT 'USD',
  balance_cents INTEGER NOT NULL,
  balance_date INTEGER NOT NULL DEFAULT 0,   -- unix seconds, from SimpleFIN
  seen_at INTEGER NOT NULL,                  -- unix seconds, last sync that returned it
  excluded INTEGER NOT NULL DEFAULT 0,
  flipped INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE manual_entries (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

-- One row per local day: the net worth at the end of that day (last write wins).
CREATE TABLE snapshots (
  day TEXT PRIMARY KEY,                      -- YYYY-MM-DD in TIMEZONE
  total_cents INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Read-only keys for the wall monitor and phones. Only a SHA-256 hash is stored.
CREATE TABLE read_keys (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);

CREATE TABLE sync_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  ok INTEGER NOT NULL,
  message TEXT NOT NULL
);

CREATE TABLE login_failures (
  at INTEGER NOT NULL
);
