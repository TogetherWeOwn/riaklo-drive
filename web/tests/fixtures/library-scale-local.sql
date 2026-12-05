-- Local only. Apply after library.sql to extend the tied listing to 1,000 files.
WITH RECURSIVE items(n) AS (SELECT 151 UNION ALL SELECT n + 1 FROM items WHERE n < 1000)
INSERT INTO drive_entries (account_id, id, parent_id, name, kind, size, added_at, modified_at)
SELECT '4fb28b99-fb58-4396-8ca6-cc8450dee650', printf('00000000-0000-4000-9000-%012d', n),
  '00000000-0000-4000-8000-000000000001', printf('Fixture %04d.txt', n), 'file', n, 1700000000000, 1700000000000
FROM items;
