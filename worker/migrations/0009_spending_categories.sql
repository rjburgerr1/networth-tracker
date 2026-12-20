-- Your own category for a merchant, used before the built-in rules. A transaction matches when its
-- cleaned-up description contains the pattern, like 'blue bottle' or 'amazon'.
CREATE TABLE category_rules (
  pattern TEXT PRIMARY KEY,
  category TEXT NOT NULL
);
