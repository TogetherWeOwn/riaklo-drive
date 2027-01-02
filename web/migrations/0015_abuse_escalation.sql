-- Evidence preservation holds survive Trash expiry and account closure purge until explicitly lifted.
CREATE TABLE drive_preservation_holds (
  account_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  request_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, file_id)
) STRICT;

-- Member-facing moderation notice outbox (opaque account ID only; no filename, content or bearer link).
CREATE TABLE drive_member_notices (
  request_id TEXT PRIMARY KEY NOT NULL,
  account_id TEXT NOT NULL,
  target TEXT NOT NULL CHECK (target IN ('share', 'file', 'account')),
  target_id TEXT NOT NULL,
  disabled INTEGER NOT NULL CHECK (disabled IN (0, 1)),
  created_at INTEGER NOT NULL,
  notified_at INTEGER,
  retry_at INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX drive_member_notices_notify ON drive_member_notices (retry_at, created_at) WHERE notified_at IS NULL;
CREATE INDEX drive_member_notices_retention ON drive_member_notices (created_at);

-- Who issued or revoked each invitation. Carries no code, email or member account ID.
CREATE TABLE drive_invite_audit (
  seq INTEGER PRIMARY KEY,
  actor TEXT NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('issue', 'revoke')),
  invitation_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX drive_invite_audit_retention ON drive_invite_audit (created_at);
