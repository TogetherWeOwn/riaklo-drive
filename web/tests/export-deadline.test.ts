import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { type Result } from '../src/lib/drive.ts';
import { Library } from '../src/lib/server/library.ts';
import { Lifecycle, trashCutoff } from '../src/lib/server/lifecycle.ts';

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const START = Date.parse('2026-06-01T12:00:00.000Z');
const memberA = '4fb28b99-fb58-4396-8ca6-cc8450dee650';
const memberB = 'cf4ecb1b-6812-4244-a299-fcb65f6762db';
const entryId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const migrationsDir = new URL('../migrations/', import.meta.url);
const schema = readdirSync(migrationsDir)
  .filter((name) => name.endsWith('.sql'))
  .sort()
  .map((name) => readFileSync(new URL(name, migrationsDir), 'utf8'))
  .join('\n');

function setup(t: TestContext) {
  let now = START;
  t.mock.method(Date, 'now', () => now);
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  sqlite.exec(schema);
  sqlite.exec('PRAGMA foreign_keys = ON');
  const db = {
    prepare(sql: string) {
      return {
        bind(...args: SQLInputValue[]) {
          return {
            all() {
              const results = sqlite.prepare(sql).all(...args).map((row) => ({ ...row }));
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

  return {
    sqlite,
    clock: {
      now: () => now,
      set(next: number) { now = next; }
    },
    libraryA: new Library(db, memberA),
    libraryB: new Library(db, memberB),
    lifecycleA: new Lifecycle(db, memberA),
    lifecycleB: new Lifecycle(db, memberB)
  };
}

function value<T>(result: Result<T>): T {
  assert.ok(result.ok, JSON.stringify(result));
  return result.value;
}

async function publishFile(library: Library, id: string, name: string, parent: string | null = null) {
  const objectKey = crypto.randomUUID();
  value(await library.reserve({ id, parent, name, size: 32 }, objectKey));
  value(await library.publish(id));
  return objectKey;
}

async function manifestIds(lifecycle: Lifecycle, now: number, deleteAfter?: number) {
  const page = await lifecycle.manifest('', trashCutoff(now, deleteAfter));
  assert.equal(page.next, null);
  return page.entries.map((entry) => entry.id);
}

test('trashed files and folders drop from export listings and link access at the exact 30-day boundary when the sweep is late', async (t) => {
  const { sqlite, clock, libraryA, libraryB, lifecycleA, lifecycleB } = setup(t);
  const activeId = entryId(1);
  const trashedId = entryId(2);
  const nestedId = entryId(3);

  const activeKey = await publishFile(libraryA, activeId, 'Active.txt');
  const trashedKey = await publishFile(libraryA, trashedId, 'Trashed.txt');
  const folder = value(await libraryA.createFolder(null, 'Trashed folder'));
  const nestedKey = await publishFile(libraryA, nestedId, 'Nested.txt', folder.id);
  const otherKey = await publishFile(libraryB, trashedId, 'Other member.txt');

  value(await lifecycleA.trash(trashedId));
  value(await lifecycleA.trash(folder.id));

  const deadline = START + THIRTY_DAYS_MS;

  clock.set(deadline - 1);
  assert.deepEqual(await manifestIds(lifecycleA, clock.now()), [activeId, trashedId, nestedId, folder.id].sort());
  assert.deepEqual(await lifecycleA.exportFile(trashedId, clock.now()), { name: 'Trashed.txt', size: 32, objectKey: trashedKey });
  assert.deepEqual(await lifecycleA.exportFile(nestedId, clock.now()), { name: 'Nested.txt', size: 32, objectKey: nestedKey });
  assert.deepEqual(await lifecycleA.exportFile(activeId, clock.now()), { name: 'Active.txt', size: 32, objectKey: activeKey });

  clock.set(deadline);
  assert.deepEqual(await manifestIds(lifecycleA, clock.now()), [activeId]);
  assert.equal(await lifecycleA.exportFile(trashedId, clock.now()), null);
  assert.equal(await lifecycleA.exportFile(nestedId, clock.now()), null);
  assert.deepEqual(await lifecycleA.exportFile(activeId, clock.now()), { name: 'Active.txt', size: 32, objectKey: activeKey });
  assert.deepEqual(await manifestIds(lifecycleB, clock.now()), [trashedId]);
  assert.deepEqual(await lifecycleB.exportFile(trashedId, clock.now()), { name: 'Other member.txt', size: 32, objectKey: otherKey });

  const unpurged = sqlite.prepare(
    'SELECT count(*) AS total FROM drive_entries WHERE account_id = ? AND trashed_at IS NOT NULL AND purge_attempt_at IS NULL'
  ).get(memberA) as { total: number };
  assert.equal(unpurged.total, 3);

  clock.set(deadline + 1);
  assert.deepEqual(await manifestIds(lifecycleA, clock.now()), [activeId]);
  assert.equal(await lifecycleA.exportFile(trashedId, clock.now()), null);
  assert.equal(await lifecycleA.exportFile(nestedId, clock.now()), null);
});

test('workspace closure preserves only Trash still eligible at close and ends link access at the exact 30-day closure boundary', async (t) => {
  const { sqlite, clock, libraryA, libraryB, lifecycleA, lifecycleB } = setup(t);
  const activeId = entryId(10);
  const expiredAtCloseId = entryId(11);
  const keptAtCloseId = entryId(12);

  const activeKey = await publishFile(libraryA, activeId, 'Active.txt');
  await publishFile(libraryA, expiredAtCloseId, 'Expired at close.txt');
  const keptKey = await publishFile(libraryA, keptAtCloseId, 'Kept at close.txt');
  const otherKey = await publishFile(libraryB, activeId, 'Other member active.txt');

  value(await lifecycleA.trash(expiredAtCloseId));
  clock.set(START + 1);
  value(await lifecycleA.trash(keptAtCloseId));

  const closeAt = START + THIRTY_DAYS_MS;
  clock.set(closeAt);
  await lifecycleA.close();
  const closure = await lifecycleA.state();
  const deleteAfter = closeAt + THIRTY_DAYS_MS;
  assert.deepEqual(closure, { deleteAfter });

  assert.deepEqual(await manifestIds(lifecycleA, closeAt, deleteAfter), [activeId, keptAtCloseId]);
  assert.deepEqual(await lifecycleA.exportFile(activeId, closeAt), { name: 'Active.txt', size: 32, objectKey: activeKey });
  assert.deepEqual(await lifecycleA.exportFile(keptAtCloseId, closeAt), { name: 'Kept at close.txt', size: 32, objectKey: keptKey });
  assert.equal(await lifecycleA.exportFile(expiredAtCloseId, closeAt), null);

  const originalKeptDeadline = START + 1 + THIRTY_DAYS_MS;
  clock.set(originalKeptDeadline);
  assert.deepEqual(await manifestIds(lifecycleA, clock.now(), deleteAfter), [activeId, keptAtCloseId]);
  assert.deepEqual(await lifecycleA.exportFile(keptAtCloseId, clock.now()), { name: 'Kept at close.txt', size: 32, objectKey: keptKey });
  assert.equal(await lifecycleA.exportFile(expiredAtCloseId, clock.now()), null);

  clock.set(deleteAfter - 1);
  assert.deepEqual(await manifestIds(lifecycleA, clock.now(), deleteAfter), [activeId, keptAtCloseId]);
  assert.deepEqual(await lifecycleA.exportFile(activeId, clock.now()), { name: 'Active.txt', size: 32, objectKey: activeKey });
  assert.deepEqual(await lifecycleA.exportFile(keptAtCloseId, clock.now()), { name: 'Kept at close.txt', size: 32, objectKey: keptKey });
  assert.equal(await lifecycleA.exportFile(expiredAtCloseId, clock.now()), null);

  clock.set(deleteAfter);
  assert.equal(await lifecycleA.exportFile(activeId, clock.now()), null);
  assert.equal(await lifecycleA.exportFile(keptAtCloseId, clock.now()), null);
  assert.equal(await lifecycleA.exportFile(expiredAtCloseId, clock.now()), null);
  assert.deepEqual(await manifestIds(lifecycleB, clock.now()), [activeId]);
  assert.deepEqual(await lifecycleB.exportFile(activeId, clock.now()), { name: 'Other member active.txt', size: 32, objectKey: otherKey });

  const unpurged = sqlite.prepare(
    'SELECT count(*) AS total FROM drive_entries WHERE account_id = ? AND purge_attempt_at IS NULL'
  ).get(memberA) as { total: number };
  assert.equal(unpurged.total, 3);

  clock.set(deleteAfter + 1);
  assert.equal(await lifecycleA.exportFile(activeId, clock.now()), null);
  assert.equal(await lifecycleA.exportFile(keptAtCloseId, clock.now()), null);
});
