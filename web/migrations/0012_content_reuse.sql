ALTER TABLE drive_entries ADD COLUMN content_hash TEXT;

CREATE INDEX drive_content_reuse ON drive_entries (account_id, content_hash)
  WHERE content_hash IS NOT NULL AND purge_attempt_at IS NULL;

DROP INDEX drive_object_key;
CREATE INDEX drive_object_key ON drive_entries (object_key, account_id) WHERE object_key IS NOT NULL;

-- A newly reserved key must be fresh. Published references are attached by UPDATE.
CREATE TRIGGER drive_allocate_object
BEFORE INSERT ON drive_entries
WHEN NEW.object_key IS NOT NULL AND EXISTS (
  SELECT 1 FROM drive_entries WHERE object_key = NEW.object_key
)
BEGIN
  SELECT RAISE(ABORT, 'drive_object_key_in_use');
END;
