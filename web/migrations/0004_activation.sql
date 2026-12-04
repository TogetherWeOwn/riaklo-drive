ALTER TABLE drive_usage ADD COLUMN activated INTEGER NOT NULL DEFAULT 0 CHECK (activated IN (0, 1));

UPDATE drive_usage SET activated = 1 WHERE EXISTS (
  SELECT 1 FROM drive_entries
  WHERE drive_entries.account_id = drive_usage.account_id AND object_key IS NOT NULL AND pending_size IS NULL
);
