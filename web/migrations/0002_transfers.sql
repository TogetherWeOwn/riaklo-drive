ALTER TABLE drive_entries ADD COLUMN object_key TEXT;
ALTER TABLE drive_entries ADD COLUMN pending_size INTEGER
  CHECK (pending_size IS NULL OR (pending_size BETWEEN 0 AND 268435456 AND kind = 'file' AND size = 0 AND object_key IS NOT NULL));

CREATE UNIQUE INDEX drive_object_key ON drive_entries (object_key) WHERE object_key IS NOT NULL;
CREATE INDEX drive_pending_uploads ON drive_entries (account_id, parent_id) WHERE pending_size IS NOT NULL;
