-- One target per account or manual entry, and one for the net worth total. Debts have their payoff instead.
CREATE TABLE goals (
  item_id TEXT PRIMARY KEY,                  -- accounts.id or manual_entries.id; '' for the total
  target_cents INTEGER NOT NULL,             -- with the sign the admin page shows
  day TEXT                                   -- YYYY-MM-DD to reach it by, or NULL
);
