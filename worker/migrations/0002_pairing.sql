-- Screens waiting to be paired. The screen makes its own read key and sends only the hash;
-- approving its code in the admin page moves the hash to read_keys.
CREATE TABLE pairings (
  code TEXT PRIMARY KEY,
  key_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL
);
