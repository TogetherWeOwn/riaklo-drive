CREATE TABLE drive_shares (
  id TEXT PRIMARY KEY NOT NULL,
  key_hash TEXT NOT NULL,
  account_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
) STRICT;
CREATE INDEX drive_share_file ON drive_shares (account_id, file_id, expires_at) WHERE revoked_at IS NULL;

CREATE TRIGGER drive_share_trash
AFTER UPDATE OF trash_root ON drive_entries
WHEN OLD.trash_root IS NULL AND NEW.trash_root IS NOT NULL AND NEW.kind = 'file'
BEGIN
  UPDATE drive_shares SET revoked_at = coalesce(NEW.trashed_at, NEW.modified_at)
  WHERE account_id = NEW.account_id AND file_id = NEW.id AND revoked_at IS NULL;
END;

CREATE TRIGGER drive_share_purge
AFTER DELETE ON drive_entries
WHEN OLD.kind = 'file'
BEGIN
  UPDATE drive_shares SET revoked_at = coalesce(OLD.purge_attempt_at, OLD.modified_at)
  WHERE account_id = OLD.account_id AND file_id = OLD.id AND revoked_at IS NULL;
END;

CREATE TABLE drive_abuse_actions (
  seq INTEGER PRIMARY KEY,
  target TEXT NOT NULL CHECK (target IN ('share', 'file', 'account')),
  account_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  disabled INTEGER NOT NULL CHECK (disabled IN (0, 1)),
  actor TEXT NOT NULL,
  request_id TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX drive_abuse_target ON drive_abuse_actions (target, account_id, target_id, seq DESC);

CREATE VIEW drive_disabled AS
SELECT a.target, a.account_id, a.target_id FROM drive_abuse_actions a
WHERE a.disabled = 1 AND a.seq = (
  SELECT b.seq FROM drive_abuse_actions b
  WHERE b.target = a.target AND b.account_id = a.account_id AND b.target_id = a.target_id
  ORDER BY b.seq DESC LIMIT 1
);

CREATE VIEW drive_shareable_files AS
SELECT e.account_id, e.id, e.name, e.size, e.object_key AS objectKey FROM drive_entries e
WHERE e.kind = 'file' AND e.object_key IS NOT NULL AND e.pending_size IS NULL
  AND e.trash_root IS NULL AND e.purge_attempt_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM drive_closures c WHERE c.account_id = e.account_id)
  AND NOT EXISTS (
    SELECT 1 FROM drive_disabled d WHERE d.account_id = e.account_id
      AND ((d.target = 'file' AND d.target_id = e.id) OR (d.target = 'account' AND d.target_id = e.account_id))
  );

CREATE TABLE drive_abuse_reports (
  request_id TEXT PRIMARY KEY NOT NULL,
  share_id TEXT NOT NULL REFERENCES drive_shares (id),
  reason TEXT NOT NULL CHECK (reason IN ('child-safety', 'copyright', 'other')),
  created_at INTEGER NOT NULL,
  notified_at INTEGER,
  retry_at INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX drive_abuse_report_share ON drive_abuse_reports (share_id, created_at);
CREATE INDEX drive_abuse_notify ON drive_abuse_reports (retry_at, created_at) WHERE notified_at IS NULL;
