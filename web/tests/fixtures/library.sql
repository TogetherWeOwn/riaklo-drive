-- Synthetic accounts used by the preview session adapter. Run only on a test database.
INSERT INTO drive_entries (account_id, id, parent_id, name, kind, size, added_at, modified_at) VALUES
  ('4fb28b99-fb58-4396-8ca6-cc8450dee650', '00000000-0000-4000-8000-000000000001', NULL, 'Fixture files', 'folder', 0, 1700000000000, 1700000000000),
  ('4fb28b99-fb58-4396-8ca6-cc8450dee650', '00000000-0000-4000-8000-000000000002', NULL, 'Projects', 'folder', 0, 1700000000000, 1700000000000),
  ('4fb28b99-fb58-4396-8ca6-cc8450dee650', '00000000-0000-4000-8000-000000000003', '00000000-0000-4000-8000-000000000002', 'Drafts', 'folder', 0, 1700000000000, 1700000000000),
  ('4fb28b99-fb58-4396-8ca6-cc8450dee650', '00000000-0000-4000-8000-000000000004', NULL, 'A notes.txt', 'file', 123, 1700000000000, 1700000000000),
  ('cf4ecb1b-6812-4244-a299-fcb65f6762db', '00000000-0000-4000-8000-000000000005', NULL, 'B files', 'folder', 0, 1700000000000, 1700000000000),
  ('cf4ecb1b-6812-4244-a299-fcb65f6762db', '00000000-0000-4000-8000-000000000006', NULL, 'B notes.txt', 'file', 456, 1700000000000, 1700000000000);

-- Three pages fit the cloud D1 write budget, including indexes and usage triggers.
-- All timestamps tie so pagination must use the ID tie-breaker.
WITH RECURSIVE items(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM items WHERE n < 150)
INSERT INTO drive_entries (account_id, id, parent_id, name, kind, size, added_at, modified_at)
SELECT '4fb28b99-fb58-4396-8ca6-cc8450dee650', printf('00000000-0000-4000-9000-%012d', n),
  '00000000-0000-4000-8000-000000000001', printf('Fixture %04d.txt', n), 'file', n, 1700000000000, 1700000000000
FROM items;
