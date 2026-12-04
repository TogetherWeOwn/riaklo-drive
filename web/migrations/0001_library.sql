CREATE TABLE drive_entries (
  account_id TEXT NOT NULL,
  id TEXT NOT NULL,
  parent_id TEXT,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  kind TEXT NOT NULL CHECK (kind IN ('folder', 'file')),
  size INTEGER NOT NULL CHECK (size BETWEEN 0 AND 9007199254740991 AND (kind = 'file' OR size = 0)),
  added_at INTEGER NOT NULL,
  modified_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, id),
  FOREIGN KEY (account_id, parent_id) REFERENCES drive_entries (account_id, id)
) STRICT;

CREATE UNIQUE INDEX drive_sibling_name ON drive_entries (account_id, coalesce(parent_id, ''), name);
CREATE INDEX drive_listing ON drive_entries (account_id, parent_id, added_at DESC, id DESC);
CREATE INDEX drive_folder_listing ON drive_entries (account_id, parent_id, added_at DESC, id DESC) WHERE kind = 'folder';

CREATE TABLE drive_usage (
  account_id TEXT PRIMARY KEY NOT NULL,
  bytes INTEGER NOT NULL CHECK (bytes BETWEEN 0 AND 9007199254740991)
) STRICT;

CREATE TRIGGER drive_entry_insert_parent
BEFORE INSERT ON drive_entries
WHEN NEW.parent_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM drive_entries
  WHERE account_id = NEW.account_id AND id = NEW.parent_id AND kind = 'folder'
)
BEGIN
  SELECT RAISE(ABORT, 'drive_invalid_parent');
END;

CREATE TRIGGER drive_entry_move
BEFORE UPDATE OF parent_id ON drive_entries
WHEN NEW.parent_id IS NOT NULL AND NEW.parent_id IS NOT OLD.parent_id
BEGIN
  SELECT RAISE(ABORT, 'drive_invalid_parent') WHERE NOT EXISTS (
    SELECT 1 FROM drive_entries
    WHERE account_id = NEW.account_id AND id = NEW.parent_id AND kind = 'folder'
  );
  SELECT RAISE(ABORT, 'drive_folder_cycle') WHERE OLD.kind = 'folder' AND EXISTS (
    WITH RECURSIVE ancestors(id, parent_id) AS (
      SELECT id, parent_id FROM drive_entries
      WHERE account_id = NEW.account_id AND id = NEW.parent_id
      UNION ALL
      SELECT entry.id, entry.parent_id FROM drive_entries AS entry
      JOIN ancestors ON entry.id = ancestors.parent_id
      WHERE entry.account_id = NEW.account_id
    )
    SELECT 1 FROM ancestors WHERE id = OLD.id
  );
END;

CREATE TRIGGER drive_entry_identity
BEFORE UPDATE OF account_id, id, kind, added_at ON drive_entries
BEGIN
  SELECT RAISE(ABORT, 'drive_immutable_entry');
END;

CREATE TRIGGER drive_usage_insert
AFTER INSERT ON drive_entries
WHEN NEW.kind = 'file'
BEGIN
  INSERT INTO drive_usage (account_id, bytes) VALUES (NEW.account_id, NEW.size)
  ON CONFLICT (account_id) DO UPDATE SET bytes = bytes + NEW.size;
END;

CREATE TRIGGER drive_usage_update
AFTER UPDATE OF size ON drive_entries
WHEN NEW.size <> OLD.size
BEGIN
  UPDATE drive_usage SET bytes = bytes - OLD.size + NEW.size WHERE account_id = NEW.account_id;
END;

CREATE TRIGGER drive_usage_delete
AFTER DELETE ON drive_entries
WHEN OLD.kind = 'file'
BEGIN
  UPDATE drive_usage SET bytes = bytes - OLD.size WHERE account_id = OLD.account_id;
END;
