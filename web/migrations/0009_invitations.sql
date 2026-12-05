CREATE TABLE drive_invitations (
  id TEXT PRIMARY KEY NOT NULL,
  code_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  redeemed_at INTEGER,
  account_id TEXT,
  CHECK (account_id IS NULL OR redeemed_at IS NOT NULL),
  CHECK (revoked_at IS NULL OR redeemed_at IS NULL)
) STRICT;

CREATE UNIQUE INDEX drive_invitation_seats ON drive_invitations(account_id) WHERE account_id IS NOT NULL;
