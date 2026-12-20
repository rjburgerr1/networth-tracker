-- The spending challenge: posted transactions from SimpleFIN, and friends whose Workers are paired with this one.

-- NULL: decided by the account's name and balance (checking and credit cards count; savings and brokerage don't).
ALTER TABLE accounts ADD COLUMN spending INTEGER;

CREATE TABLE transactions (
  id TEXT PRIMARY KEY,                       -- accounts.id + ':' + SimpleFIN's transaction id
  account_id TEXT NOT NULL,
  day TEXT NOT NULL,                         -- YYYY-MM-DD in TIMEZONE, when it happened
  amount_cents INTEGER NOT NULL,             -- negative: money out of the account
  description TEXT NOT NULL DEFAULT '',
  transfer INTEGER NOT NULL DEFAULT 0,       -- 1: found to be a move between your own accounts
  choice TEXT,                               -- NULL: decided automatically; 'count' or 'skip': set by you
  seen_at INTEGER NOT NULL
);
CREATE INDEX transactions_day ON transactions (day);
CREATE INDEX transactions_account ON transactions (account_id, day);

-- Each side keeps the key it uses to read the other's feed (encrypted with APP_SECRET), and only a hash of
-- the key the other side uses to read its own.
CREATE TABLE friends (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT NOT NULL UNIQUE,                  -- their Worker's origin, like https://networth.them.workers.dev
  their_key TEXT NOT NULL,
  my_key_hash TEXT NOT NULL UNIQUE,
  share_spent INTEGER NOT NULL DEFAULT 0,    -- 1: they also see the dollars you spend each day
  feed TEXT,                                 -- their last feed, as JSON
  fetched_at INTEGER,
  error TEXT,
  created_at INTEGER NOT NULL
);

-- An invite you made and haven't had accepted yet. Only a hash of its secret is stored.
CREATE TABLE friend_invites (
  secret_hash TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);
