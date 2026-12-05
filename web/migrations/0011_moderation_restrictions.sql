-- Keep current enforcement separately from the actor and request history.
CREATE TABLE drive_active_restrictions (
  target TEXT NOT NULL CHECK (target IN ('share', 'file', 'account')),
  account_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  PRIMARY KEY (target, account_id, target_id)
) STRICT;

CREATE INDEX drive_restrictions_account ON drive_active_restrictions (account_id);

INSERT INTO drive_active_restrictions (target, account_id, target_id)
SELECT target, account_id, target_id FROM drive_disabled
WHERE (target = 'account' AND NOT EXISTS (
    SELECT 1 FROM drive_closures c WHERE c.account_id = drive_disabled.account_id AND c.delete_after <= unixepoch() * 1000
  )) OR (target = 'file' AND EXISTS (
    SELECT 1 FROM drive_entries e WHERE e.account_id = drive_disabled.account_id AND e.id = drive_disabled.target_id
  )) OR (target = 'share' AND EXISTS (
    SELECT 1 FROM drive_shares s WHERE s.account_id = drive_disabled.account_id AND s.id = drive_disabled.target_id
  ));

DROP VIEW drive_disabled;
CREATE VIEW drive_disabled AS SELECT target, account_id, target_id FROM drive_active_restrictions;

CREATE TRIGGER drive_moderation_restriction AFTER INSERT ON drive_abuse_actions
BEGIN
  DELETE FROM drive_active_restrictions
    WHERE NEW.disabled = 0 AND target = NEW.target AND account_id = NEW.account_id AND target_id = NEW.target_id;
  INSERT INTO drive_active_restrictions (target, account_id, target_id)
    SELECT NEW.target, NEW.account_id, NEW.target_id WHERE NEW.disabled = 1
    ON CONFLICT DO NOTHING;
END;

CREATE TRIGGER drive_file_restriction_delete AFTER DELETE ON drive_entries
BEGIN
  DELETE FROM drive_active_restrictions WHERE target = 'file' AND account_id = OLD.account_id AND target_id = OLD.id;
END;

CREATE TRIGGER drive_share_restriction_delete AFTER DELETE ON drive_shares
BEGIN
  DELETE FROM drive_active_restrictions WHERE target = 'share' AND account_id = OLD.account_id AND target_id = OLD.id;
END;
