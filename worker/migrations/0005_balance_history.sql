-- One row per account or manual entry per local day (last write wins), for the trend graphs.
-- Debts aren't here: their trend comes from debt_events.
CREATE TABLE balance_history (
  item_id TEXT NOT NULL,                     -- accounts.id or manual_entries.id
  day TEXT NOT NULL,                         -- YYYY-MM-DD in TIMEZONE
  balance_cents INTEGER NOT NULL,            -- as stored, before "flipped"
  PRIMARY KEY (item_id, day)
) WITHOUT ROWID;
