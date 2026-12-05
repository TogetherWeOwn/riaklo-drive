CREATE INDEX drive_abuse_reports_retention ON drive_abuse_reports (created_at);
CREATE INDEX drive_abuse_actions_retention ON drive_abuse_actions (created_at);

ALTER TABLE drive_invitations ADD COLUMN recipient_account_id TEXT
  CHECK (recipient_account_id IS NULL OR (
    length(recipient_account_id) = 64 AND recipient_account_id NOT GLOB '*[^0-9a-f]*'
    AND (account_id IS NULL OR account_id = recipient_account_id)
  ));
CREATE INDEX drive_invitation_recipient ON drive_invitations (recipient_account_id)
  WHERE recipient_account_id IS NOT NULL;
