ALTER TABLE drive_entries ADD COLUMN trash_root TEXT;
ALTER TABLE drive_entries ADD COLUMN trashed_at INTEGER;
ALTER TABLE drive_entries ADD COLUMN purge_attempt_at INTEGER;

DROP INDEX drive_sibling_name;
CREATE UNIQUE INDEX drive_sibling_name ON drive_entries (account_id, coalesce(parent_id, ''), name)
  WHERE trash_root IS NULL;
CREATE INDEX drive_trash ON drive_entries (account_id, trash_root, trashed_at);
CREATE INDEX drive_trash_expiry ON drive_entries (trashed_at) WHERE trashed_at IS NOT NULL;
CREATE INDEX drive_purge_retry ON drive_entries (purge_attempt_at) WHERE purge_attempt_at IS NOT NULL;

CREATE TABLE drive_closures (
  account_id TEXT PRIMARY KEY NOT NULL,
  delete_after INTEGER NOT NULL
) STRICT;
CREATE INDEX drive_closure_expiry ON drive_closures (delete_after);

CREATE TRIGGER drive_lifecycle_insert
BEFORE INSERT ON drive_entries
BEGIN
  SELECT RAISE(ABORT, 'drive_account_closed') WHERE EXISTS (
    SELECT 1 FROM drive_closures WHERE account_id = NEW.account_id
  );
  SELECT RAISE(ABORT, 'drive_invalid_parent') WHERE EXISTS (
    SELECT 1 FROM drive_entries
    WHERE account_id = NEW.account_id AND id = NEW.parent_id AND trash_root IS NOT NULL
  );
END;

CREATE TRIGGER drive_lifecycle_edit
BEFORE UPDATE OF name, parent_id ON drive_entries
WHEN NEW.trash_root IS NULL
BEGIN
  SELECT RAISE(ABORT, 'drive_account_closed') WHERE EXISTS (
    SELECT 1 FROM drive_closures WHERE account_id = NEW.account_id
  );
  SELECT RAISE(ABORT, 'drive_invalid_parent') WHERE NEW.parent_id IS NOT OLD.parent_id AND EXISTS (
    SELECT 1 FROM drive_entries
    WHERE account_id = NEW.account_id AND id = NEW.parent_id AND trash_root IS NOT NULL
  );
END;

CREATE TRIGGER drive_lifecycle_publish
BEFORE UPDATE OF pending_size ON drive_entries
WHEN OLD.pending_size IS NOT NULL AND NEW.pending_size IS NULL AND EXISTS (
  SELECT 1 FROM drive_closures WHERE account_id = NEW.account_id
)
BEGIN
  SELECT RAISE(ABORT, 'drive_account_closed');
END;
