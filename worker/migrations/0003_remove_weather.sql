-- The weather colors feature is gone; forget the saved location.
DELETE FROM settings WHERE key IN ('location', 'weather');
