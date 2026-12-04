CREATE TABLE support_messages (
  id TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('contact', 'report')),
  request_id TEXT NOT NULL,
  reported_request_id TEXT,
  reply_email TEXT,
  message TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;

CREATE INDEX support_messages_reported_request
  ON support_messages(reported_request_id) WHERE reported_request_id IS NOT NULL;
