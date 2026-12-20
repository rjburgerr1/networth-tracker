-- Debts you track by hand, with an optional automatic payment. What's owed is the sum of
-- the debt's events, so every change stays visible and can be undone.
CREATE TABLE debts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  payment_cents INTEGER,                     -- NULL: no automatic payment
  frequency TEXT,                            -- weekly, biweekly or monthly
  next_day TEXT,                             -- YYYY-MM-DD in TIMEZONE, next payment to post
  month_day INTEGER,                         -- 1-31, so the 31st comes back after a short month
  created_at INTEGER NOT NULL
);

CREATE TABLE debt_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  debt_id TEXT NOT NULL REFERENCES debts(id),
  day TEXT NOT NULL,
  kind TEXT NOT NULL,                        -- start, scheduled, payment, charge or set
  change_cents INTEGER NOT NULL,             -- positive: owe more
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX debt_events_debt ON debt_events (debt_id, id);
