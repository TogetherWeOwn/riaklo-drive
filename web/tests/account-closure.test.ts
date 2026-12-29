import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { unstable_splitSqlQuery } from 'wrangler';
import type { WorkerEnv } from '../src/lib/server/core.ts';
import { receiveCoreClosures } from '../src/lib/server/core-closures.ts';
import { purgeExpired, RETENTION_MS } from '../src/lib/server/lifecycle.ts';
import { MAX_RECORD_AGE_MS, purgeModerationAndInvitations } from '../src/lib/server/retention.ts';
import { Signals } from '../src/lib/server/signals.ts';
import { Storage } from '../src/lib/server/storage.ts';
import type { TransferUpload } from '../src/lib/server/transfer-upload.ts';

const [leaving, staying] = ['a'.repeat(64), 'b'.repeat(64)];
const closedAt = Date.parse('2024-06-01T12:00:00Z');
const deleteAfter = closedAt + RETENTION_MS;
const moderatedAt = closedAt - 86_400_000;

test('a closed account leaves only what the policy lists, for as long as it states', async (t) => {
  const local = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: 'export default {}', d1Databases: ['DRIVE_LIBRARY']
  }));
  t.after(() => local.dispose());
  const db = await local.getD1Database('DRIVE_LIBRARY') as unknown as D1Database;
  const migrations = new URL('../migrations/', import.meta.url);
  for (const migration of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    await db.batch(unstable_splitSqlQuery(readFileSync(new URL(migration, migrations), 'utf8')).map(sql => db.prepare(sql)));
  }

  const objects = new Set<string>();
  for (const [account, name] of [[leaving, 'leaving'], [staying, 'staying']]) {
    const entry = db.prepare(`INSERT INTO drive_entries
      (account_id, id, name, kind, size, added_at, modified_at, object_key, trash_root, trashed_at)
      VALUES (?1, ?2, ?2, 'file', 1, 1, 1, ?2, ?3, ?4)`);
    const files = [`${name}-file`, `${name}-trash`];
    files.forEach((id) => objects.add(id));
    await db.batch([
      entry.bind(account, files[0], null, null),
      entry.bind(account, files[1], files[1], closedAt - 1),
      db.prepare('INSERT INTO drive_invitations (id, code_hash, expires_at, redeemed_at, account_id) VALUES (?1, ?1, 9999999999, 1, ?2)')
        .bind(name + '-seat', account),
      db.prepare('INSERT INTO drive_invitations (id, code_hash, expires_at, recipient_account_id) VALUES (?1, ?1, 9999999999, ?2)')
        .bind(name + '-pending', account),
      db.prepare('INSERT INTO drive_beta_members VALUES (?)').bind(account),
      ...['plain', 'reported', 'disabled'].map((kind) => db.prepare(
        'INSERT INTO drive_shares (id, key_hash, account_id, file_id, expires_at) VALUES (?1, ?1, ?2, ?3, 9999999999999)'
      ).bind(`${name}-${kind}`, account, files[0]))
    ]);
  }
  await db.batch([
    db.prepare("INSERT INTO drive_abuse_reports (request_id, share_id, reason, created_at) VALUES ('report', 'leaving-reported', 'copyright', ?)")
      .bind(moderatedAt),
    ...[['share', 'leaving-disabled'], ['account', leaving]].map(([target, id]) => db.prepare(`INSERT INTO drive_abuse_actions
      (target, account_id, target_id, disabled, actor, request_id, created_at) VALUES (?1, ?2, ?3, 1, 'fixture-staff', ?1, ?4)`)
      .bind(target, leaving, id, moderatedAt)),
    db.prepare("INSERT INTO drive_repeat_infringements (account_id, item_id) VALUES (?, 'leaving-file')").bind(leaving)
  ]);

  const { results: tables } = await db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE 'drive_%'").all<{ name: string }>();
  const mentions = async (account: string) => {
    const found: Record<string, unknown[]> = {};
    for (const { name } of tables) {
      const { results } = await db.prepare(`SELECT * FROM ${name}`).all();
      const rows = results.filter((row) => Object.values(row).includes(account));
      if (rows.length) found[name] = rows;
    }
    return found;
  };
  const neighbor = await mentions(staying);
  assert.deepEqual(Object.keys(await mentions(leaving)).sort(), ['drive_abuse_actions', 'drive_active_restrictions', 'drive_beta_members',
    'drive_entries', 'drive_invitations', 'drive_repeat_infringements', 'drive_shares', 'drive_usage']);

  const storage = new Storage({
    async fetch(url: URL) {
      objects.delete(url.pathname.replace('/objects/', ''));
      return Response.json(null);
    }
  } as unknown as Fetcher);
  let acknowledge = 204;
  const run = async (now: number, phase?: 'window' | 'purge') => {
    const acknowledged: unknown[] = [];
    const fetch = t.mock.method(globalThis, 'fetch', async (url: URL, init?: RequestInit) => {
      if (!url.pathname.endsWith('/ack')) {
        return Response.json({ closures: phase ? [{ id: 'e'.repeat(43), account_id: leaving, phase,
          delete_after: deleteAfter / 1000, account_closed_at: closedAt / 1000 }] : [] });
      }
      acknowledged.push((init?.body as URLSearchParams).get('phase'));
      return new Response(null, { status: acknowledge });
    });
    const finish = await receiveCoreClosures({
      DRIVE_LIFECYCLE_ENABLED: 'true', DRIVE_CORE_ISSUER: 'https://account.example.test', DRIVE_CORE_CLOSURE_KEY: 'k'.repeat(43)
    } as WorkerEnv, db, new Signals(), now);
    await purgeExpired(db, storage, {} as DurableObjectNamespace<TransferUpload>, now);
    await purgeModerationAndInvitations(db, now);
    await finish?.().catch(() => {});
    fetch.mock.restore();
    return acknowledged;
  };

  assert.deepEqual(await run(closedAt, 'window'), ['window']);
  assert.deepEqual(await run(deleteAfter - 1, 'purge'), [], 'files stay for the full 30 days');
  const stored = () => [...objects].filter((key) => key.startsWith('leaving')).length;
  assert.equal(stored(), 2);
  acknowledge = 500;
  assert.deepEqual(await run(deleteAfter, 'purge'), ['purge']);
  acknowledge = 204;
  assert.deepEqual(await run(deleteAfter, 'purge'), ['purge'], 'a lost acknowledgment is sent again');
  assert.equal(stored(), 0);

  const marker = [{ account_id: leaving, delete_after: 0 }];
  const purged = await mentions(leaving);
  assert.deepEqual(purged.drive_closures, marker, 'the permanent closure marker holds only the account ID');
  assert.deepEqual(Object.keys(purged).sort(),
    ['drive_abuse_actions', 'drive_closures', 'drive_repeat_infringements', 'drive_shares']);
  assert.deepEqual(purged.drive_shares.map((row) => (row as { id: string }).id).sort(), ['leaving-disabled', 'leaving-reported']);

  await run(moderatedAt + MAX_RECORD_AGE_MS - 1);
  assert.deepEqual(await mentions(leaving), purged, 'moderation history stays for 1,095 days');
  await run(moderatedAt + MAX_RECORD_AGE_MS);
  assert.deepEqual(Object.keys(await mentions(leaving)).sort(), ['drive_closures', 'drive_repeat_infringements']);

  const threeYears = Date.parse('2027-06-01T12:00:00Z');
  await run(threeYears - 1);
  assert.equal((await mentions(leaving)).drive_repeat_infringements.length, 1);
  await run(threeYears);
  assert.deepEqual(await mentions(leaving), { drive_closures: marker });

  await assert.rejects(db.prepare(`INSERT INTO drive_entries (account_id, id, name, kind, size, added_at, modified_at)
    VALUES (?, 'again', 'again', 'folder', 0, 1, 1)`).bind(leaving).run(), /drive_account_closed/, 'the marker still blocks the account');
  const { drive_entries: files, ...rest } = await mentions(staying);
  const { drive_entries: filesBefore, drive_usage: usage, ...restBefore } = neighbor;
  assert.deepEqual(files, filesBefore.filter((row) => (row as { id: string }).id === 'staying-file'), 'only their own expired Trash went');
  assert.deepEqual({ ...rest, drive_usage: undefined }, { ...restBefore, drive_usage: undefined });
  assert.equal(usage.length, 1);
});
