-- Existing file shares retain their former policy and URLs. A creation time
-- distinguishes the links issued by the file and folder beta.
ALTER TABLE drive_shares ADD COLUMN created_at INTEGER;
ALTER TABLE drive_abuse_reports ADD COLUMN entry_id TEXT;

CREATE INDEX drive_active_shares ON drive_shares (account_id, expires_at) WHERE revoked_at IS NULL;

DROP TRIGGER drive_share_trash;
CREATE TRIGGER drive_share_trash
AFTER UPDATE OF trash_root ON drive_entries
WHEN OLD.trash_root IS NULL AND NEW.trash_root IS NOT NULL
BEGIN
  UPDATE drive_shares SET revoked_at = coalesce(NEW.trashed_at, NEW.modified_at)
  WHERE account_id = NEW.account_id AND file_id = NEW.id AND revoked_at IS NULL;
END;

DROP TRIGGER drive_share_purge;
CREATE TRIGGER drive_share_purge
AFTER DELETE ON drive_entries
BEGIN
  UPDATE drive_shares SET revoked_at = coalesce(OLD.purge_attempt_at, OLD.modified_at)
  WHERE account_id = OLD.account_id AND file_id = OLD.id AND revoked_at IS NULL;
END;
