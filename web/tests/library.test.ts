import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { Library, parseLibraryPage } from '../src/lib/server/library.ts';
import { Lifecycle } from '../src/lib/server/lifecycle.ts';
import { type Result } from '../src/lib/drive.ts';

const fixture = readFileSync(new URL('./fixtures/library.sql', import.meta.url), 'utf8');
const scaleFixture = readFileSync(new URL('./fixtures/library-scale-local.sql', import.meta.url), 'utf8');
const schema = ['0001_library', '0002_transfers', '0003_lifecycle', '0004_activation', '0005_abuse', '0007_beta_enrollment', '0012_content_reuse'].map((migration) =>
  readFileSync(new URL(`../migrations/${migration}.sql`, import.meta.url), 'utf8')
).join('\n');
const memberA = '4fb28b99-fb58-4396-8ca6-cc8450dee650';
const memberB = 'cf4ecb1b-6812-4244-a299-fcb65f6762db';
const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;

function setup(t: TestContext) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  sqlite.exec(schema);
  sqlite.exec(fixture);
  sqlite.exec(scaleFixture);
  // Execute the repository's prepared statements and triggers in real SQLite.
  const log: { sql: string; args: unknown[] }[] = [];
  const db = {
    prepare(sql: string) {
      return {
        bind(...args: Parameters<ReturnType<DatabaseSync['prepare']>['all']>) {
          log.push({ sql, args });
          return {
            all() {
              const results = sqlite.prepare(sql).all(...args);
              return { results, meta: sqlite.prepare('SELECT changes() AS changes').get() };
            },
            run() { return { meta: sqlite.prepare(sql).run(...args) }; }
          };
        }
      };
    },
    async batch(statements: { all(): unknown }[]) {
      return statements.map((statement) => statement.all());
    }
  } as unknown as D1Database;
  return { a: new Library(db, memberA), b: new Library(db, memberB), db, sqlite, log };
}

function value<T>(result: Result<T>): T {
  assert.ok(result.ok, JSON.stringify(result));
  return result.value;
}

function page(direction: 'before' | 'after', cursor: string) {
  return value(parseLibraryPage(new URLSearchParams({ [direction]: cursor })));
}

test('library paginates 1,000 tied items in both directions without rename drift', async (t) => {
  const { a } = setup(t);
  const first = value(await a.list(id(1)));
  assert.equal(first.entries.length, 50);
  assert.equal(first.previous, null);
  const seen = first.entries.map((entry) => entry.id);
  const boundary = first.entries.at(-1)!;
  value(await a.rename(boundary.id, 'Renamed boundary.txt'));
  let current = first;
  while (current.next) {
    const next = value(await a.list(id(1), page('after', current.next)));
    assert.ok(next.previous);
    const previous = value(await a.list(id(1), page('before', next.previous)));
    assert.deepEqual(previous.entries.map((entry) => entry.id), current.entries.map((entry) => entry.id));
    seen.push(...next.entries.map((entry) => entry.id));
    current = next;
  }
  assert.deepEqual(seen, Array.from({ length: 1000 }, (_, i) =>
    `00000000-0000-4000-9000-${String(1000 - i).padStart(12, '0')}`));
  assert.deepEqual(parseLibraryPage(new URLSearchParams({ after: 'incomplete' })), { ok: false, problem: 'invalid' });
  assert.deepEqual(parseLibraryPage(new URLSearchParams(`before=${first.next}&after=${first.next}`)), {
    ok: false, problem: 'invalid'
  });
});

test('library scopes reads and writes to the authenticated account', async (t) => {
  const { a, b } = setup(t);
  const missing = { ok: false, problem: 'missing' };
  const duplicate = { ok: false, problem: 'duplicate' };
  const cycle = { ok: false, problem: 'folderCycle' };
  assert.deepEqual(value(await b.list(null)).entries.map((entry) => entry.id), [id(6), id(5)]);
  assert.deepEqual(await a.list(id(5)), missing);
  assert.deepEqual(await b.list(id(1)), missing);
  assert.deepEqual(await a.find(id(6)), missing);
  assert.deepEqual(await a.rename(id(6), 'Wrong member'), missing);
  assert.deepEqual(await b.move(id(4), id(5)), missing);
  assert.deepEqual(await a.move(id(4), id(5)), missing);
  assert.deepEqual(await a.move(id(4), id(6)), missing);
  assert.deepEqual(await a.createFolder(id(5), 'Wrong member'), missing);

  assert.deepEqual(await a.rename(id(2), 'Fixture files'), duplicate);
  assert.deepEqual(await a.move(id(2), id(2)), cycle);
  assert.deepEqual(await a.move(id(2), id(3)), cycle);
  const ownFolder = value(await a.createFolder(id(3), 'Review'));
  assert.equal(value(await a.move(id(4), ownFolder.id)).parent, ownFolder.id);
  assert.deepEqual(value(await a.list(ownFolder.id)).path.map((folder) => folder.name), ['Projects', 'Drafts', 'Review']);
  assert.equal(value(await a.list(id(3))).used, 500623);
  assert.equal(value(await b.list(id(5))).used, 456);
  assert.equal(value(await a.move(id(4), null)).parent, null);
  assert.deepEqual(value(await a.list(null, undefined, { foldersOnly: true })).entries.map((entry) => entry.id), [id(2), id(1)]);
  assert.deepEqual(await a.move(ownFolder.id, ownFolder.id), cycle);
  value(await a.createFolder(id(1), 'Projects'));
  assert.deepEqual(await a.move(id(2), id(1)), duplicate);
  assert.equal(value(await a.move(id(2), null)).parent, null);
  const target = value(await a.createFolder(id(1), 'Destination'));
  assert.equal(value(await a.move(id(2), target.id)).parent, target.id);
  assert.deepEqual(value(await a.list(ownFolder.id)).path.map((folder) => folder.name),
    ['Fixture files', 'Destination', 'Projects', 'Drafts', 'Review']);
});

test('preview access requires a current seat when beta enrollment applies and denies restricted accounts', async (t) => {
  const { a, b, sqlite } = setup(t);
  assert.equal(await a.previewAccess(false), true);
  assert.equal(await a.previewAccess(true), false);
  assert.equal(await a.enroll(20), true);
  assert.equal(await a.previewAccess(true), true);
  assert.equal(await b.previewAccess(true), false);

  sqlite.prepare(`
    INSERT INTO drive_abuse_actions (target, account_id, target_id, disabled, actor, request_id, created_at)
    VALUES ('account', ?, ?, 1, 'fixture', 'fixture-disable', 1700000000000)
  `).run(memberA, memberA);
  assert.equal(await a.previewAccess(false), false);
  assert.equal(await a.previewAccess(true), false);
  assert.equal(await b.previewAccess(false), true);
});

test('file recording and storage totals remain consistent across retries and rejected writes', async (t) => {
  const { a, b, sqlite } = setup(t);
  const file = { id: id(7), parent: null, name: 'New file.txt', size: 10 };
  const original = value(await a.recordFile(file));
  assert.deepEqual(value(await a.recordFile(file)), original);
  value(await a.move(file.id, id(2)));
  const renamed = value(await a.rename(file.id, 'Moved and renamed.txt'));
  assert.deepEqual(value(await a.recordFile(file)), renamed);
  assert.deepEqual(await a.recordFile({ ...file, size: 11 }), { ok: false, problem: 'duplicate' });
  assert.deepEqual(await a.recordFile({ ...file, id: id(8), name: 'A notes.txt' }), { ok: false, problem: 'duplicate' });
  assert.equal(value(await a.list(null)).used, 500633);
  assert.equal(value(await b.list(null)).used, 456);
  sqlite.prepare('UPDATE drive_entries SET size = 20 WHERE account_id = ? AND id = ?').run(memberA, id(7));
  assert.equal(value(await a.list(null)).used, 500643);
  sqlite.prepare('DELETE FROM drive_entries WHERE account_id = ? AND id = ?').run(memberA, id(7));
  assert.equal(value(await a.list(null)).used, 500623);
});

test('pending uploads reserve an owner-scoped entry and publish its size exactly once', async (t) => {
  const { a, b } = setup(t);
  const input = { id: id(7), parent: id(3), name: 'Pending file.txt', size: 20 };
  const key = crypto.randomUUID();
  value(await a.reserve(input, key));
  assert.equal((await a.transfer(input.id))?.objectKey, key);
  assert.equal(await b.transfer(input.id), null);
  const pending = { includePending: true };
  const folder = value(await a.list(id(3), undefined, pending));
  assert.deepEqual(folder.pendingUploads.map((row) => ({ ...row })), [{ id: input.id, name: input.name, size: input.size }]);
  assert.deepEqual(value(await b.list(null, undefined, pending)).pendingUploads, []);
  assert.deepEqual(await b.list(id(3), undefined, pending), { ok: false, problem: 'missing' });
  assert.deepEqual(value(await a.list(id(3))).pendingUploads, []);
  assert.deepEqual(await a.find(input.id), { ok: false, problem: 'missing' });
  assert.deepEqual(await a.move(input.id, null), { ok: false, problem: 'missing' });
  assert.deepEqual(await a.rename(input.id, 'Other name'), { ok: false, problem: 'missing' });
  assert.ok(!folder.entries.some((entry) => entry.id === input.id));
  assert.equal(value(await a.list(null)).used, 500623);
  assert.deepEqual(await b.publish(input.id), { ok: false, problem: 'missing' });

  const published = value(await a.publish(input.id));
  assert.deepEqual(value(await a.publish(input.id)), published);
  assert.equal((await a.transfer(input.id))?.pendingSize, null);
  assert.equal(value(await a.list(null)).used, 500643);
  assert.deepEqual(value(await a.list(id(3), undefined, pending)).pendingUploads, []);
  await a.discard(input.id);
  assert.deepEqual(value(await a.find(input.id)), published);
});

test('download lookup applies the latest file moderation action within the owning account', async (t) => {
  const { a, b, sqlite } = setup(t);
  const input = { id: id(7), parent: null, name: 'Moderated file.txt', size: 20 };
  const key = crypto.randomUUID();
  value(await a.reserve(input, key));
  value(await a.publish(input.id));
  value(await b.reserve(input, crypto.randomUUID()));
  value(await b.publish(input.id));
  const now = Date.now();
  const action = sqlite.prepare(`
    INSERT INTO drive_abuse_actions (target, account_id, target_id, disabled, actor, request_id, created_at)
    VALUES ('file', ?, ?, ?, 'test-operator', ?, ?)
  `);

  assert.equal((await a.downloadable(input.id, now))?.objectKey, key);
  action.run(memberA, input.id, 1, crypto.randomUUID(), now);
  assert.equal(await a.downloadable(input.id, now), null);
  assert.ok(await b.downloadable(input.id, now));
  action.run(memberA, input.id, 0, crypto.randomUUID(), now);
  assert.equal((await a.downloadable(input.id, now))?.objectKey, key);
});

test('export links stop at the 30-day deadline when the retention sweep is late', async (t) => {
  const { a, db } = setup(t);
  const lifecycle = new Lifecycle(db, memberA);
  const input = { id: id(7), parent: null, name: 'Late sweep.txt', size: 20 };
  value(await a.reserve(input, crypto.randomUUID()));
  value(await a.publish(input.id));
  const minute = 60 * 1000;
  const deadline = Date.now() + 30 * 24 * 60 * minute;

  value(await lifecycle.trash(input.id));
  assert.ok(await lifecycle.exportFile(input.id, deadline - minute));
  assert.equal(await lifecycle.exportFile(input.id, deadline + minute), null);

  value(await lifecycle.restore(input.id));
  await lifecycle.close();
  assert.ok(await lifecycle.exportFile(input.id, deadline - minute));
  assert.equal(await lifecycle.exportFile(input.id, deadline + minute), null);
});

test('pending upload capacity is shared across folders and scoped to the account', async (t) => {
  const { a, b } = setup(t);
  const pending = Array.from({ length: 17 }, (_, i) => ({
    id: crypto.randomUUID(),
    parent: i % 2 ? id(1) : null,
    name: `Pending ${i}.txt`,
    size: 20
  }));
  for (const input of pending.slice(0, 16)) {
    value(await a.reserve(input, crypto.randomUUID()));
  }
  const next = pending[16];
  const nextKey = crypto.randomUUID();
  assert.deepEqual(await a.reserve(next, nextKey), { ok: false, problem: 'pendingUploadsFull' });
  value(await b.reserve(next, crypto.randomUUID()));

  await a.discard(pending[0].id);
  value(await a.reserve(next, nextKey));
});

test('publication preserves the pending reservation if the account closed after upload started', async (t) => {
  const { a, sqlite } = setup(t);
  const input = { id: id(7), parent: null, name: 'Pending file.txt', size: 20 };
  value(await a.reserve(input, crypto.randomUUID()));
  sqlite.prepare('INSERT INTO drive_closures VALUES (?, ?)').run(memberA, Date.now());
  assert.deepEqual(await a.publish(input.id), { ok: false, problem: 'accountClosed' });
  assert.equal((await a.transfer(input.id))?.pendingSize, input.size);
  assert.equal(sqlite.prepare('SELECT activated FROM drive_usage WHERE account_id = ?').get(memberA)?.activated, 0);
});

const hitIds = (listing: { hits: { id: string }[] }) => listing.hits.map((hit) => hit.id);

test('name search matches any part of a name case-insensitively and shows each hit folder path', async (t) => {
  const { a } = setup(t);
  value(await a.recordFile({ id: id(7), parent: id(3), name: 'Quarterly Budget.txt', size: 5 }));

  const found = value(await a.search('BUDGET'));
  assert.equal(found.query, 'BUDGET');
  assert.deepEqual(found.hits.map((hit) => ({ id: hit.id, kind: hit.kind, path: hit.path.map((folder) => folder.name) })),
    [{ id: id(7), kind: 'file', path: ['Projects', 'Drafts'] }]);
  assert.deepEqual(found.hits.map((hit) => hit.name), ['Quarterly Budget.txt']);
  assert.equal(found.previous, null);
  assert.equal(found.next, null);

  // A prefix, a suffix and an interior fragment all match, and folders are hits too.
  assert.deepEqual(hitIds(value(await a.search('quart'))), [id(7)]);
  assert.deepEqual(hitIds(value(await a.search('.TXT'))).includes(id(7)), true);
  const folder = value(await a.search('drAfts'));
  assert.deepEqual(folder.hits.map((hit) => ({ id: hit.id, kind: hit.kind, path: hit.path.map((part) => part.id) })),
    [{ id: id(3), kind: 'folder', path: [id(2)] }]);
  // A hit at the top level has an empty path, which the page labels as My files.
  assert.deepEqual(value(await a.search('A notes')).hits.map((hit) => [hit.id, hit.path]), [[id(4), []]]);
  assert.deepEqual(value(await a.search('no such name')).hits, []);
});

test('name search treats wildcards, escapes and SQL text as literal characters', async (t) => {
  const { a } = setup(t);
  value(await a.recordFile({ id: id(7), parent: null, name: '100% done_final.txt', size: 1 }));
  value(await a.recordFile({ id: id(8), parent: null, name: '100 percent done final.txt', size: 1 }));
  assert.deepEqual(hitIds(value(await a.search('%'))), [id(7)]);
  assert.deepEqual(hitIds(value(await a.search('_'))), [id(7)]);
  assert.deepEqual(hitIds(value(await a.search('100% done_'))), [id(7)]);
  assert.deepEqual(hitIds(value(await a.search('\\'))), []);
  assert.deepEqual(hitIds(value(await a.search("' OR 1=1 --"))), []);
  assert.deepEqual(hitIds(value(await a.search('%%'))), []);
});

test('name search is scoped to the signed-in account', async (t) => {
  const { a, b } = setup(t);
  assert.deepEqual(value(await b.search('notes')).hits.map((hit) => hit.id), [id(6)]);
  assert.deepEqual(value(await a.search('notes')).hits.map((hit) => hit.id), [id(4)]);
  assert.deepEqual(value(await a.search('B notes')).hits, []);
  assert.deepEqual(value(await b.search('A notes')).hits, []);
  assert.deepEqual(value(await b.search('fixture')).hits, []);
  assert.deepEqual(hitIds(value(await a.search('files'))), [id(1)]);
  assert.deepEqual(hitIds(value(await b.search('files'))), [id(5)]);
  // Same cursor, other member: the page holds only that member's rows.
  const first = value(await a.search('fixture'));
  assert.ok(first.next);
  assert.deepEqual(value(await b.search('fixture', page('after', first.next))).hits, []);
  // Paths come only from the member's own folders, even when a name matches in both accounts.
  assert.deepEqual(value(await b.search('b files')).hits.map((hit) => hit.path), [[]]);
});

test('name search leaves out Trash and shows an upload only after it publishes', async (t) => {
  const { a, sqlite } = setup(t);
  value(await a.recordFile({ id: id(7), parent: id(3), name: 'Trashed budget.txt', size: 5 }));
  value(await a.reserve({ id: id(8), parent: id(3), name: 'Pending budget.txt', size: 5 }, crypto.randomUUID()));
  value(await a.recordFile({ id: id(9), parent: id(3), name: 'Kept budget.txt', size: 5 }));
  assert.deepEqual(hitIds(value(await a.search('budget'))).sort(), [id(7), id(9)].sort());
  sqlite.prepare("UPDATE drive_entries SET trash_root = id, trashed_at = 1 WHERE account_id = ? AND id = ?").run(memberA, id(7));
  assert.deepEqual(hitIds(value(await a.search('budget'))), [id(9)]);
  value(await a.publish(id(8)));
  assert.deepEqual(hitIds(value(await a.search('budget'))).sort(), [id(8), id(9)].sort());
});

test('name search leaves out everything inside a trashed folder', async (t) => {
  const { a, sqlite } = setup(t);
  value(await a.recordFile({ id: id(7), parent: id(3), name: 'Inside budget.txt', size: 5 }));
  assert.deepEqual(hitIds(value(await a.search('budget'))), [id(7)]);
  // Trashing a folder marks it and every descendant with the folder as the trash root.
  sqlite.prepare('UPDATE drive_entries SET trash_root = ?, trashed_at = 1 WHERE account_id = ? AND id IN (?, ?)')
    .run(id(3), memberA, id(3), id(7));
  assert.deepEqual(value(await a.search('budget')).hits, []);
  assert.deepEqual(value(await a.search('drafts')).hits, []);
});

test('name search pages 1,001 matches in both directions with a stable cursor', async (t) => {
  const { a } = setup(t);
  const first = value(await a.search('FIXTURE'));
  assert.equal(first.hits.length, 50);
  assert.equal(first.previous, null);
  assert.ok(first.hits.every((hit) => hit.path.map((folder) => folder.name).join() === 'Fixture files' || hit.id === id(1)));
  const seen = hitIds(first);
  const pages = [first];
  for (let current = first; current.next;) {
    const next = value(await a.search('FIXTURE', page('after', current.next)));
    assert.ok(next.previous);
    assert.deepEqual(hitIds(value(await a.search('FIXTURE', page('before', next.previous)))), hitIds(current));
    seen.push(...hitIds(next));
    pages.push(next);
    current = next;
  }
  assert.equal(pages.length, 21);
  const back = value(await a.search('FIXTURE', page('before', pages[1].previous!)));
  assert.equal(back.previous, null);
  assert.deepEqual(hitIds(back), hitIds(first));
  assert.equal(seen.length, 1001);
  assert.equal(new Set(seen).size, 1001);
  // Ties on added_at fall back to the ID, newest first, with the folder sorting last.
  assert.deepEqual(seen, [
    ...Array.from({ length: 1000 }, (_, i) => `00000000-0000-4000-9000-${String(1000 - i).padStart(12, '0')}`), id(1)
  ]);
  assert.equal(pages.at(-1)!.hits.length, 1);
  assert.equal(pages.at(-1)!.next, null);
  // A rename does not move a hit between pages because the cursor uses the immutable add time.
  value(await a.rename(pages[1].hits[0].id, 'Renamed fixture.txt'));
  assert.deepEqual(hitIds(value(await a.search('FIXTURE', page('after', pages[0].next!)))), hitIds(pages[1]));
  // A narrower query stays within one page.
  assert.deepEqual(hitIds(value(await a.search('fixture 1000'))), ['00000000-0000-4000-9000-000000001000']);
});

test('every name search statement reads through an account-keyed index, never a full table scan', async (t) => {
  const { a, sqlite, log } = setup(t);
  assert.ok(value(await a.search('fixture 1')).hits.length > 0);
  const statements = log.filter(({ sql }) => sql.includes('LIKE'));
  assert.equal(statements.length, 2, 'hits and path walk');
  for (const { sql, args } of statements) {
    const plan = sqlite.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args as never[]).map((row) => String(row.detail));
    assert.ok(plan.some((line) => line.startsWith('SEARCH drive_entries') && line.includes('account_id=?')), plan.join('\n'));
    assert.ok(plan.every((line) => !line.startsWith('SCAN drive_entries')), plan.join('\n'));
  }
});
