CREATE TABLE drive_repeat_infringements (
  account_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  account_closed_at INTEGER,
  PRIMARY KEY (account_id, item_id)
) STRICT;
