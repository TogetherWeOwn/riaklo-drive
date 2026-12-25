-- Who opened or acted on which report. Changes to a member's access stay in drive_abuse_actions.
CREATE TABLE drive_staff_access (
  seq INTEGER PRIMARY KEY,
  actor TEXT NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('read', 'moderate')),
  request_id TEXT NOT NULL,
  report_id TEXT,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX drive_staff_access_retention ON drive_staff_access (created_at);
