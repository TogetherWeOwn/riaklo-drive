-- Leave headroom for one fixture multipart upload and one maximum-size reservation.
INSERT INTO drive_entries (account_id, id, name, kind, size, added_at, modified_at)
VALUES
  ('4fb28b99-fb58-4396-8ca6-cc8450dee650', '51edc53e-1e94-4c1d-9827-33fb38e36c61', 'Retained test bytes', 'file', 4744757089, 1, 1),
  ('cf4ecb1b-6812-4244-a299-fcb65f6762db', '51edc53e-1e94-4c1d-9827-33fb38e36c61', 'Retained test bytes', 'file', 4744757089, 1, 1);
