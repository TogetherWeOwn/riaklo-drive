-- Items disabled over a copyright report. Kept longer than the moderation history.
CREATE TABLE drive_repeat_infringements (
  account_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  PRIMARY KEY (account_id, item_id)
) STRICT;
