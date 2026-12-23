import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { unstable_splitSqlQuery } from 'wrangler';
import type { ReportReason } from '../src/lib/shares.ts';
import { Abuse, type AbuseTarget } from '../src/lib/server/abuse.ts';
import { RETENTION_MS } from '../src/lib/server/lifecycle.ts';
import { MAX_RECORD_AGE_MS, purgeModerationAndInvitations } from '../src/lib/server/retention.ts';

const account = 'a'.repeat(64);
const other = 'b'.repeat(64);

async function library(t: { after(fn: () => unknown): void }) {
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

test('records are deleted three calendar years after the account closes and not before', async (t) => {
  const { db, file, moderate, kept } = await library(t);
  const own = await file();
  const open = await file(other);
  await moderate('file', own, 'copyright');
  await moderate('file', open, 'copyright', true, other);
  for (const [closed, deadline] of [
    ['2027-06-01T12:00:00.250Z', '2030-06-01T12:00:00.250Z'],
    ['2028-02-29T00:00:00.000Z', '2031-03-01T00:00:00.000Z']
  ]) {
    await db.prepare('INSERT OR REPLACE INTO drive_closures (account_id, delete_after) VALUES (?, ?)')
      .bind(account, Date.parse(closed) + RETENTION_MS).run();
    await db.prepare('INSERT OR IGNORE INTO drive_repeat_infringements VALUES (?, ?)').bind(account, own).run();
    await purgeModerationAndInvitations(db, Date.parse(deadline) - 1);
    assert.deepEqual(await kept(), [own], `kept until ${deadline}`);
    const purged = await purgeModerationAndInvitations(db, Date.parse(deadline));
    assert.equal(purged.repeatInfringementsDeleted, 1);
    assert.deepEqual(await kept(), [], `deleted at ${deadline}`);
  }
  assert.deepEqual(await kept(other), [open], 'an open account keeps its records');

  assert.equal((await moderate('file', own, 'copyright'))?.changed, false);
  assert.deepEqual(await kept(), [own], 'the download window still records');
  await db.prepare('UPDATE drive_closures SET delete_after = ? WHERE account_id = ?').bind(Date.now(), account).run();
  await db.prepare('DELETE FROM drive_repeat_infringements WHERE account_id = ?').bind(account).run();
  await moderate('file', own, 'copyright');
  assert.deepEqual(await kept(), [], 'nothing is recorded once the account is due for purge');
});
