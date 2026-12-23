import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { unstable_splitSqlQuery } from 'wrangler';
import type { ReportReason } from '../src/lib/shares.ts';
import { Abuse, type AbuseTarget } from '../src/lib/server/abuse.ts';
import type { WorkerEnv } from '../src/lib/server/core.ts';
import { receiveCoreClosures } from '../src/lib/server/core-closures.ts';
import { RETENTION_MS } from '../src/lib/server/lifecycle.ts';
import { MAX_RECORD_AGE_MS, purgeModerationAndInvitations } from '../src/lib/server/retention.ts';
import { Signals } from '../src/lib/server/signals.ts';

const account = 'a'.repeat(64);
const other = 'b'.repeat(64);

async function library(t: TestContext) {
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
  const file = async (owner = account) => {
    const id = crypto.randomUUID();
    await db.prepare(`
      INSERT INTO drive_entries (account_id, id, name, kind, size, added_at, modified_at, object_key)
      VALUES (?1, ?2, ?2, 'file', 1, 1, 1, ?2)
    `).bind(owner, id).run();
    return id;
  };
  const share = async (item: string, owner = account) => {
    const id = crypto.randomUUID();
    await db.prepare('INSERT INTO drive_shares (id, key_hash, account_id, file_id, expires_at) VALUES (?, ?, ?, ?, ?)')
      .bind(id, id, owner, item, Date.now() + RETENTION_MS).run();
    return id;
  };
  const moderate = async (target: AbuseTarget, id: string, reason?: ReportReason, disabled = true, owner = account) =>
    await new Abuse(db).moderate(target, owner, id, disabled, crypto.randomUUID(), reason);
  const kept = async (owner = account) => (await db.prepare(
    'SELECT item_id AS item FROM drive_repeat_infringements WHERE account_id = ? ORDER BY item_id'
  ).bind(owner).all<{ item: string }>()).results.map(({ item }) => item);
  return { db, file, share, moderate, kept };
}

test('items disabled over a copyright report still count after the moderation history is deleted', async (t) => {
  const { db, file, share, moderate, kept } = await library(t);
  const [reported, linked, unsafe, unexplained] = [await file(), await file(), await file(), await file()];
  await moderate('file', reported, 'copyright');
  const link = await share(linked);
  await moderate('share', link, 'copyright');
  await moderate('file', linked, 'copyright');
  await moderate('file', unsafe, 'child-safety');
  assert.deepEqual(await moderate('file', unexplained), { changed: true, repeatInfringerCount: 4 });
  assert.deepEqual(await kept(), [reported, linked].sort(), 'only copyright items outlive the history, once each');

  const start = Date.now();
  await db.prepare('UPDATE drive_abuse_actions SET created_at = ?').bind(start).run();
  const actions = () => db.prepare('SELECT count(*) AS n FROM drive_abuse_actions').first('n');
  await purgeModerationAndInvitations(db, start + MAX_RECORD_AGE_MS - 1);
  assert.equal(await actions(), 5);
  await purgeModerationAndInvitations(db, start + MAX_RECORD_AGE_MS);
  assert.equal(await actions(), 0, 'the general history keeps its own deadline');

  await db.prepare('DELETE FROM drive_entries WHERE account_id = ? AND id = ?').bind(account, reported).run();
  assert.deepEqual(await moderate('file', await file(), 'copyright'), { changed: true, repeatInfringerCount: 3 });
});

test('a copyright report on an item that is already disabled is recorded, and lifting or missing items are not', async (t) => {
  const { file, moderate, kept } = await library(t);
  const item = await file();
  await moderate('file', item, 'other');
  assert.deepEqual(await kept(), []);
  assert.deepEqual(await moderate('file', item, 'copyright'), { changed: false, repeatInfringerCount: 1 });
  assert.deepEqual(await kept(), [item]);
  assert.deepEqual(await moderate('file', item, 'copyright', false), { changed: true, repeatInfringerCount: 1 });
  assert.deepEqual(await kept(), [item], 'lifting a restriction does not lower the count');

  const cleared = await file();
  await moderate('file', cleared, 'other');
  await moderate('file', cleared, 'copyright', false);
  await moderate('account', account, 'copyright');
  assert.equal(await moderate('file', crypto.randomUUID(), 'copyright'), null);
  assert.equal(await moderate('file', item, 'copyright', true, other), null);
  assert.deepEqual([await kept(), await kept(other)], [[item], []]);
});

type Closure = { delete_after: number; phase: 'window' | 'purge'; account_closed_at?: number };

async function deliver(t: TestContext, db: D1Database, closure: Closure, ackStatus = 204) {
  const acknowledged: string[] = [];
  const fetch = t.mock.method(globalThis, 'fetch', async (url: URL, init?: RequestInit) => {
    if (!url.pathname.endsWith('/ack')) {
      return Response.json({ closures: [{ id: 'e'.repeat(43), account_id: account, ...closure }] });
    }
    acknowledged.push((init?.body as URLSearchParams).get('phase')!);
    return new Response(null, { status: ackStatus });
  });
  try {
    const finish = await receiveCoreClosures({
      DRIVE_LIFECYCLE_ENABLED: 'true', DRIVE_CORE_ISSUER: 'https://account.example.test', DRIVE_CORE_CLOSURE_KEY: 'k'.repeat(43)
    } as WorkerEnv, db, new Signals());
    await finish?.();
    return { acknowledged };
  } catch (error) {
    return { acknowledged, error: (error as Error).message };
  } finally {
    fetch.mock.restore();
  }
}

const seconds = (date: string) => Date.parse(date) / 1000;
const window = RETENTION_MS / 1000;

for (const { name, closedAt, deadline, wait, phases } of [
  { name: 'immediate closure', closedAt: '2024-06-01T12:00:00Z', deadline: '2027-06-01T12:00:00Z', wait: 0, phases: ['purge'] },
  { name: 'closure with a download window', closedAt: '2024-06-01T12:00:00Z', deadline: '2027-06-01T12:00:00Z', wait: window, phases: ['window', 'purge'] },
  { name: 'closure first seen at purge', closedAt: '2024-06-01T12:00:00Z', deadline: '2027-06-01T12:00:00Z', wait: window, phases: ['purge'] },
  { name: 'closure on a leap day', closedAt: '2024-02-29T00:00:00Z', deadline: '2027-03-01T00:00:00Z', wait: 0, phases: ['purge'] }
] as const) {
  test(`${name}: records are deleted three calendar years after the account closed`, async (t) => {
    const { db, file, moderate, kept } = await library(t);
    const [own, open] = [await file(), await file(other)];
    await moderate('file', own, 'copyright');
    await moderate('file', open, 'copyright', true, other);
    const closure = { account_closed_at: seconds(closedAt), delete_after: seconds(closedAt) + wait };
    for (const phase of phases) {
      if (phase === 'purge') await db.prepare('DELETE FROM drive_entries WHERE account_id = ?').bind(account).run();
      assert.deepEqual(await deliver(t, db, { ...closure, phase }), { acknowledged: [phase] });
    }
    await purgeModerationAndInvitations(db, Date.parse(deadline) - 1);
    assert.deepEqual(await kept(), [own]);
    assert.equal((await purgeModerationAndInvitations(db, Date.parse(deadline))).repeatInfringementsDeleted, 1);
    assert.deepEqual([await kept(), await kept(other)], [[], [open]]);
  });
}

test('retried purges keep the first closure date and wait for a missing one', async (t) => {
  const { db, file, moderate, kept } = await library(t);
  const own = await file();
  await moderate('file', own, 'copyright');
  const closed = seconds('2024-06-01T12:00:00Z');
  const purge = { delete_after: closed + window, phase: 'purge' } as const;
  const dates = async () => (await db.prepare('SELECT account_closed_at AS date FROM drive_repeat_infringements')
    .all<{ date: number | null }>()).results.map(({ date }) => date);

  assert.deepEqual(await deliver(t, db, { ...purge, account_closed_at: closed }), { acknowledged: [] }, 'files remain');
  await db.prepare('DELETE FROM drive_entries WHERE account_id = ?').bind(account).run();
  assert.deepEqual(await deliver(t, db, purge), { acknowledged: [], error: 'Account closure date missing' });
  assert.deepEqual(await dates(), [null]);
  await purgeModerationAndInvitations(db, Date.parse('2100-01-01T00:00:00Z'));
  assert.deepEqual(await kept(), [own], 'an undated record is never deleted');
  assert.deepEqual(await deliver(t, db, { ...purge, account_closed_at: closed + window + 1 }),
    { acknowledged: [], error: 'Invalid account closure' });

  assert.deepEqual(await deliver(t, db, { ...purge, account_closed_at: closed }, 500),
    { acknowledged: ['purge'], error: 'Account closure acknowledgment failed' });
  assert.deepEqual(await deliver(t, db, { ...purge, account_closed_at: closed }), { acknowledged: ['purge'] });
  assert.deepEqual(await dates(), [closed]);
  assert.deepEqual(await deliver(t, db, purge), { acknowledged: ['purge'] }, 'dated records need no second date');
});

test('a purge without a closure date is acknowledged when the account has no records', async (t) => {
  const { db } = await library(t);
  assert.deepEqual(await deliver(t, db, { delete_after: seconds('2024-06-01T12:00:00Z'), phase: 'purge' }), { acknowledged: ['purge'] });
});

test('records can be added during the download window but not after it', async (t) => {
  const { db, file, moderate, kept } = await library(t);
  const [first, second] = [await file(), await file()];
  const now = Math.floor(Date.now() / 1000);
  await deliver(t, db, { account_closed_at: now, delete_after: now + window, phase: 'window' });
  await moderate('file', first, 'copyright');
  assert.deepEqual(await kept(), [first]);
  await deliver(t, db, { account_closed_at: now - window, delete_after: now, phase: 'purge' });
  await moderate('file', second, 'copyright');
  assert.deepEqual(await kept(), [first]);
});
