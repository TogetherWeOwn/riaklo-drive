CREATE TABLE drive_preview_enrollment (
  account_id TEXT PRIMARY KEY NOT NULL
) STRICT;

-- Preserve access for synthetic accounts with an existing persisted workspace.
INSERT INTO drive_preview_enrollment (account_id)
SELECT account_id FROM drive_entries
UNION SELECT account_id FROM drive_usage
UNION SELECT account_id FROM drive_closures;
