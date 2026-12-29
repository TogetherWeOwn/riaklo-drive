import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { unstable_splitSqlQuery } from 'wrangler';
import { purgeExpired, RETENTION_MS } from '../src/lib/server/lifecycle.ts';
import { Storage } from '../src/lib/server/storage.ts';
import type { TransferUpload } from '../src/lib/server/transfer-upload.ts';

const [leaving, tidying] = ['a'.repeat(64), 'b'.repeat(64)];
const due = Date.UTC(2026, 11, 25);

async function drive(t: TestContext) {
  const local = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: 'export default {}', d1Databases: ['DRIVE_LIBRARY']
  }));
  t.after(() => local.dispose());
  const db = await local.getD1Database('DRIVE_LIBRARY') as unknown as D1Database;
  const migrations = new URL('../migrations/', import.meta.url);
  for (const migration of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    const statements = unstable_splitSqlQuery(readFileSync(new URL(migration, migrations), 'utf8'));
    await db.batch(statements.map(sql => db.prepare(sql)));
  }
  const objects = new Set<string>();
  const refused = new Set<string>();
  const attempts: string[] = [];
  const storage = new Storage({
    async fetch(url: URL, { method }: RequestInit) {
      const key = url.pathname.replace('/objects/', '');
      assert.equal(method, 'DELETE');
      attempts.push(key);
      if (refused.has(key)) return new Response(null, { status: 503 });
      objects.delete(key);
      return Response.json(null);
    }
  } as unknown as Fetcher);
  // Entries go in parents first. `trash` is the root the member moved to Trash.
  const add = async (owner: string, count: number, kind: 'file' | 'folder', parent: string | null, trash?: string) => {
    const ids = Array.from({ length: count }, () => crypto.randomUUID());
    await db.batch(ids.map((id) => db.prepare(`
      INSERT INTO drive_entries (account_id, id, parent_id, name, kind, size, added_at, modified_at, object_key, trash_root, trashed_at)
      VALUES (?1, ?2, NULL, ?2, ?3, ?4, 1, 1, ?5, ?6, ?7)
    `).bind(owner, id, kind, Number(kind === 'file'), kind === 'file' ? id : null,
      trash === undefined ? null : trash || id, trash === undefined ? null : due - RETENTION_MS)));
    if (parent) {
      await db.batch(ids.map((id) => db.prepare('UPDATE drive_entries SET parent_id = ? WHERE account_id = ? AND id = ?')
        .bind(parent, owner, id)));
    }
    if (kind === 'file') ids.forEach((id) => objects.add(id));
    return ids;
  };
  const left = async (owner: string) => (await db.prepare('SELECT id FROM drive_entries WHERE account_id = ?')
    .bind(owner).all<{ id: string }>()).results.map(({ id }) => id).sort();
  const sweep = (now: number) => purgeExpired(db, storage, {} as DurableObjectNamespace<TransferUpload>, now);
  return { db, objects, refused, attempts, add, left, sweep };
}

test('one sweep deletes a large trashed folder and a closed workspace on the day they are due', async (t) => {
  const { db, objects, add, left, sweep } = await drive(t);
  const [root] = await add(tidying, 1, 'folder', null, '');
  const [inner] = await add(tidying, 1, 'folder', root, root);
  await add(tidying, 70, 'file', root, root);
  await add(tidying, 20, 'file', inner, root);
  const kept = await add(tidying, 3, 'file', null);
  const [folder] = await add(leaving, 1, 'folder', null);
  await add(leaving, 40, 'file', folder);
  await db.prepare('INSERT INTO drive_closures VALUES (?, ?)').bind(leaving, due).run();

  assert.deepEqual(await sweep(due - 1), { processed: 0, failures: 0, usageRowsRemoved: 0 });
  assert.equal(objects.size, 133, 'nothing goes early');
  assert.deepEqual(await sweep(due), { processed: 133, failures: 0, usageRowsRemoved: 1 });
  assert.deepEqual(await left(tidying), kept.sort());
  assert.deepEqual(await left(leaving), []);
  assert.deepEqual([...objects].sort(), kept.sort(), 'the stored files go with their entries');
});

test('files that storage refuses to delete are tried once a sweep and hold nothing else back', async (t) => {
  const { refused, attempts, add, left, sweep } = await drive(t);
  const files = await add(tidying, 30, 'file', null, '');
  const stuck = files.slice(0, 12);
  stuck.forEach((id) => refused.add(id));
  const first = await sweep(due);
  assert.deepEqual(first, { processed: 30, failures: 12, usageRowsRemoved: 0 });
  assert.deepEqual(await left(tidying), [...stuck].sort());
  assert.equal(attempts.length, 30, 'no file is tried twice in one sweep');

  refused.clear();
  await sweep(due + 1);
  assert.deepEqual(await left(tidying), [], 'the next sweep tries them again');
});

test('a storage outage ends the sweep after one batch and loses nothing', async (t) => {
  const { refused, attempts, add, left, sweep } = await drive(t);
  const files = await add(tidying, 20, 'file', null, '');
  files.forEach((id) => refused.add(id));
  assert.deepEqual(await sweep(due), { processed: 10, failures: 10, usageRowsRemoved: 0 });
  assert.equal(attempts.length, 10);
  assert.deepEqual(await left(tidying), files.sort());
});
