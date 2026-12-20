-- Optional yearly interest in percent, like 6.5. Only projections use it; it never changes what's owed.
ALTER TABLE debts ADD COLUMN rate REAL;
