import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { unstable_splitSqlQuery } from 'wrangler';
import type { ReportReason } from '../src/lib/shares.ts';
import { Abuse, type AbuseTarget } from '../src/lib/server/abuse.ts';
import type { WorkerEnv } from '../src/lib/server/core.ts';
import { parseCoreClosureBatch, receiveCoreClosures } from '../src/lib/server/core-closures.ts';
import { purgeExpired, RETENTION_MS } from '../src/lib/server/lifecycle.ts';
import { MAX_RECORD_AGE_MS, purgeModerationAndInvitations } from '../src/lib/server/retention.ts';
import { Signals } from '../src/lib/server/signals.ts';
import { Storage } from '../src/lib/server/storage.ts';
import type { TransferUpload } from '../src/lib/server/transfer-upload.ts';

const account = 'a'.repeat(64);
const other = 'b'.repeat(64);
const staff = (requestId: string = crypto.randomUUID()) => ({ actor: 'fixture-staff', requestId });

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
  const objects = new Set<string>();
  const deletedObjects: string[] = [];
  const storage = new Storage({
    async fetch(input: RequestInfo | URL, init?: RequestInit) {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const key = url.pathname.replace(/^\/objects\//, '');
      if (init?.method === 'DELETE') {
        objects.delete(key);
        deletedObjects.push(key);
      }
      return Response.json(null);
    }
  } as unknown as Fetcher);
  const uploads = {} as DurableObjectNamespace<TransferUpload>;
  const file = async (owner = account, parentId: string | null = null) => {
    const id = crypto.randomUUID();
    await db.prepare(`
      INSERT INTO drive_entries (account_id, id, parent_id, name, kind, size, added_at, modified_at, object_key)
      VALUES (?1, ?2, ?3, ?2, 'file', 1, 1, 1, ?2)
    `).bind(owner, id, parentId).run();
    objects.add(id);
    return id;
  };
  const folder = async (owner = account) => {
    const id = crypto.randomUUID();
    await db.prepare(`
      INSERT INTO drive_entries (account_id, id, name, kind, size, added_at, modified_at)
      VALUES (?1, ?2, ?2, 'folder', 0, 1, 1)
    `).bind(owner, id).run();
    return id;
  };
  const share = async (item: string, owner = account, expiresAt = Date.now() + RETENTION_MS) => {
    const id = crypto.randomUUID();
    await db.prepare('INSERT INTO drive_shares (id, key_hash, account_id, file_id, expires_at) VALUES (?, ?, ?, ?, ?)')
      .bind(id, id, owner, item, expiresAt).run();
    return id;
  };
  const report = async (shareId: string, reason: ReportReason, entryId: string | null = null, createdAt = Date.now()) => {
    const id = crypto.randomUUID();
    await db.prepare('INSERT INTO drive_abuse_reports (request_id, share_id, entry_id, reason, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(id, shareId, entryId, reason, createdAt).run();
    return id;
  };
  const moderate = async (
    target: AbuseTarget, id: string, reason?: ReportReason, disabled = true, owner = account
  ) => await new Abuse(db).moderate(target, owner, id, disabled, staff(), reason);
  const kept = async (owner = account) => (await db.prepare(
    'SELECT item_id AS item FROM drive_repeat_infringements WHERE account_id = ? ORDER BY item_id'
  ).bind(owner).all<{ item: string }>()).results.map(({ item }) => item);
  const datesOf = async (owner = account) => (await db.prepare(
    'SELECT account_closed_at AS date FROM drive_repeat_infringements WHERE account_id = ? ORDER BY item_id'
  ).bind(owner).all<{ date: number | null }>()).results.map(({ date }) => date);
  const reset = async () => {
    await db.batch([
      db.prepare('DELETE FROM drive_abuse_reports'),
      db.prepare('DELETE FROM drive_abuse_actions'),
      db.prepare('DELETE FROM drive_active_restrictions'),
      db.prepare('DELETE FROM drive_shares'),
      db.prepare('DELETE FROM drive_entries'),
      db.prepare('DELETE FROM drive_usage'),
      db.prepare('DELETE FROM drive_closures'),
      db.prepare('DELETE FROM drive_repeat_infringements')
    ]);
    objects.clear();
    deletedObjects.length = 0;
  };
  return { db, storage, uploads, objects, deletedObjects, file, folder, share, report, moderate, kept, datesOf, reset };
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

type BatchDelivery = {
  id?: string;
  account_id: string;
  delete_after: number;
  phase: 'window' | 'purge';
  account_closed_at?: unknown;
};

async function deliverBatch(
  t: TestContext, db: D1Database, deliveries: BatchDelivery[],
  options: { now?: number; ackStatus?: number | ((id: string, phase: string) => number) } = {}
) {
  const acknowledged: { id: string; phase: string }[] = [];
  const batch = deliveries.map((entry, index) => ({
    id: entry.id ?? String(index).padStart(43, 'e'),
    ...entry
  }));
  const fetch = t.mock.method(globalThis, 'fetch', async (url: URL, init?: RequestInit) => {
    if (!url.pathname.endsWith('/ack')) return Response.json({ closures: batch });
    const params = init?.body as URLSearchParams;
    const id = params.get('id')!;
    const phase = params.get('phase')!;
    const status = typeof options.ackStatus === 'function'
      ? options.ackStatus(id, phase)
      : (options.ackStatus ?? 204);
    acknowledged.push({ id, phase });
    return new Response(null, { status });
  });
  try {
    const finish = await receiveCoreClosures({
      DRIVE_LIFECYCLE_ENABLED: 'true', DRIVE_CORE_ISSUER: 'https://account.example.test', DRIVE_CORE_CLOSURE_KEY: 'k'.repeat(43)
    } as WorkerEnv, db, new Signals(), options.now);
    await finish?.();
    return { acknowledged };
  } catch (error) {
    return { acknowledged, error: (error as Error).message };
  } finally {
    fetch.mock.restore();
  }
}

function plusThreeCalendarYearsMs(closedAtSeconds: number) {
  const closed = new Date(closedAtSeconds * 1000);
  return Date.UTC(
    closed.getUTCFullYear() + 3,
    closed.getUTCMonth(),
    closed.getUTCDate(),
    closed.getUTCHours(),
    closed.getUTCMinutes(),
    closed.getUTCSeconds()
  );
}

test('model-check: repeated item disables and history purges preserve distinct counts across permutations', async (t) => {
  const { db, file, folder, share, report, moderate, kept, reset } = await library(t);
  type Op =
    | 'file_other_f1'
    | 'file_copy_f1'
    | 'share_copy_f1'
    | 'share2_other_f1'
    | 'lift_f1'
    | 'file_other_f2'
    | 'folder_copy'
    | 'purge_1095';

  const permutations: Op[][] = [
    ['file_other_f1', 'file_copy_f1', 'purge_1095', 'lift_f1', 'file_other_f1', 'share_copy_f1'],
    ['share_copy_f1', 'file_copy_f1', 'share2_other_f1', 'purge_1095', 'share_copy_f1', 'file_other_f2', 'purge_1095'],
    ['file_other_f1', 'purge_1095', 'file_copy_f1', 'purge_1095', 'lift_f1', 'file_copy_f1'],
    ['file_copy_f1', 'lift_f1', 'purge_1095', 'file_other_f1', 'file_other_f2', 'purge_1095'],
    ['file_other_f2', 'folder_copy', 'share_copy_f1', 'purge_1095', 'file_copy_f1', 'folder_copy'],
    ['share2_other_f1', 'file_other_f1', 'purge_1095', 'share_copy_f1', 'lift_f1', 'purge_1095']
  ];

  for (const sequence of permutations) {
    await reset();
    let clock = Date.now();
    const f1 = await file();
    const f2 = await file();
    const dir = await folder();
    const nested = await file(account, dir);
    const otherItem = await file(other);
    await moderate('file', otherItem, 'copyright', true, other);

    let s1 = await share(f1, account, clock + MAX_RECORD_AGE_MS * 4);
    let s2 = await share(f1, account, clock + MAX_RECORD_AGE_MS * 4);
    const dirShare = await share(dir, account, clock + MAX_RECORD_AGE_MS * 4);
    await report(dirShare, 'copyright', nested, clock);

    const copyrightSet = new Set<string>();
    const historySet = new Set<string>();
    const activeSet = new Set<string>();
    const probe = await file();

    for (const op of sequence) {
      if (op === 'file_other_f1') {
        const res = await moderate('file', f1, 'other', true, account);
        if (!activeSet.has('file:' + f1)) {
          activeSet.add('file:' + f1);
          historySet.add(f1);
        }
        assert.equal(res?.repeatInfringerCount, new Set([...copyrightSet, ...historySet]).size, `${sequence.join('>')}:${op}`);
      } else if (op === 'file_copy_f1') {
        const res = await moderate('file', f1, 'copyright', true, account);
        if (!activeSet.has('file:' + f1)) {
          activeSet.add('file:' + f1);
          historySet.add(f1);
        }
        copyrightSet.add(f1);
        assert.equal(res?.repeatInfringerCount, new Set([...copyrightSet, ...historySet]).size, `${sequence.join('>')}:${op}`);
      } else if (op === 'share_copy_f1') {
        const res = await moderate('share', s1, 'copyright', true, account);
        if (!activeSet.has('share:' + s1)) {
          activeSet.add('share:' + s1);
          historySet.add(f1);
        }
        copyrightSet.add(f1);
        assert.equal(res?.repeatInfringerCount, new Set([...copyrightSet, ...historySet]).size, `${sequence.join('>')}:${op}`);
      } else if (op === 'share2_other_f1') {
        const res = await moderate('share', s2, 'other', true, account);
        if (!activeSet.has('share:' + s2)) {
          activeSet.add('share:' + s2);
          historySet.add(f1);
        }
        assert.equal(res?.repeatInfringerCount, new Set([...copyrightSet, ...historySet]).size, `${sequence.join('>')}:${op}`);
      } else if (op === 'lift_f1') {
        const res = await moderate('file', f1, 'copyright', false, account);
        activeSet.delete('file:' + f1);
        assert.equal(res?.repeatInfringerCount, new Set([...copyrightSet, ...historySet]).size, `${sequence.join('>')}:${op}`);
      } else if (op === 'file_other_f2') {
        const res = await moderate('file', f2, 'child-safety', true, account);
        if (!activeSet.has('file:' + f2)) {
          activeSet.add('file:' + f2);
          historySet.add(f2);
        }
        assert.equal(res?.repeatInfringerCount, new Set([...copyrightSet, ...historySet]).size, `${sequence.join('>')}:${op}`);
      } else if (op === 'folder_copy') {
        const fileRes = await moderate('file', nested, 'copyright', true, account);
        if (!activeSet.has('file:' + nested)) {
          activeSet.add('file:' + nested);
          historySet.add(nested);
        }
        copyrightSet.add(nested);
        assert.equal(fileRes?.repeatInfringerCount, new Set([...copyrightSet, ...historySet]).size);
        const shareRes = await moderate('share', dirShare, 'copyright', true, account);
        if (!activeSet.has('share:' + dirShare)) {
          activeSet.add('share:' + dirShare);
          historySet.add(dir);
        }
        copyrightSet.add(dir);
        assert.equal(shareRes?.repeatInfringerCount, new Set([...copyrightSet, ...historySet]).size);
      } else if (op === 'purge_1095') {
        await db.prepare('UPDATE drive_abuse_actions SET created_at = ?').bind(clock).run();
        clock += MAX_RECORD_AGE_MS;
        await purgeModerationAndInvitations(db, clock);
        historySet.clear();
        const check = await moderate('file', probe, 'other', false, account);
        assert.equal(check?.repeatInfringerCount, copyrightSet.size, `${sequence.join('>')}:after_purge`);
        s1 = await share(f1, account, clock + MAX_RECORD_AGE_MS * 4);
        s2 = await share(f1, account, clock + MAX_RECORD_AGE_MS * 4);
      }
      assert.deepEqual(await kept(), [...copyrightSet].sort(), `${sequence.join('>')}:${op}:kept`);
      assert.deepEqual(await kept(other), [otherItem], `${sequence.join('>')}:${op}:other`);
    }
  }
});

test('model-check: closure callbacks, conflicting/missing timestamps, retries and real purgeExpired honor calendar-year rules', async (t) => {
  const { db, storage, uploads, objects, deletedObjects, file, moderate, kept, datesOf, reset } = await library(t);

  const anchors = [
    { label: 'standard-1095d', closedAt: '2024-06-01T12:00:00Z' },
    { label: 'leap-day-1096d', closedAt: '2024-02-29T00:00:00Z' },
    { label: 'leap-spanning-1096d', closedAt: '2025-06-01T12:00:00Z' }
  ] as const;
  const modes = ['immediate', 'window-then-purge', 'missed-window'] as const;
  const schedules = ['missing-then-conflict-later', 'ack-fail-then-conflict-earlier', 'history-purge-around-closure'] as const;

  for (const anchor of anchors) {
    const closedSec = seconds(anchor.closedAt);
    const expectedExpiryMs = plusThreeCalendarYearsMs(closedSec);
    for (const mode of modes) {
      const deleteAfterSec = mode === 'immediate' ? closedSec : closedSec + window;
      const purgeNowMs = deleteAfterSec * 1000;
      for (const schedule of schedules) {
        const tag = `${anchor.label}/${mode}/${schedule}`;
        await reset();
        const item = await file();
        const openItem = await file(other);
        const staggeredAccount = 'c'.repeat(64);
        const staggeredItem = await file(staggeredAccount);

        await moderate('file', item, 'copyright', true, account);
        await moderate('file', openItem, 'copyright', true, other);
        await moderate('file', staggeredItem, 'copyright', true, staggeredAccount);
        await db.prepare('UPDATE drive_abuse_actions SET created_at = ?').bind(closedSec * 1000 - 1_000).run();

        if (mode === 'window-then-purge') {
          assert.deepEqual(
            await deliverBatch(t, db, [{ account_id: account, delete_after: deleteAfterSec, account_closed_at: closedSec, phase: 'window' }], { now: closedSec * 1000 }),
            { acknowledged: [{ id: '0'.padStart(43, 'e'), phase: 'window' }] },
            tag
          );
          assert.deepEqual(await datesOf(), [null], `${tag}:window-keeps-undated`);
        }

        if (schedule === 'history-purge-around-closure') {
          await purgeModerationAndInvitations(db, closedSec * 1000 + MAX_RECORD_AGE_MS);
          assert.deepEqual(await kept(), [item], `${tag}:survives-1095d-before-closure-ack`);
        }

        assert.deepEqual(
          await deliverBatch(t, db, [{ account_id: account, delete_after: deleteAfterSec, account_closed_at: closedSec, phase: 'purge' }], { now: purgeNowMs }),
          { acknowledged: [] },
          `${tag}:waits-while-files-remain`
        );
        assert.equal(objects.has(item), true, `${tag}:object-still-stored`);

        const purged = await purgeExpired(db, storage, uploads, purgeNowMs, new Signals());
        assert.equal(purged.failures, 0, tag);
        assert.equal(objects.has(item), false, `${tag}:object-deleted-from-offline-storage`);
        assert.ok(deletedObjects.includes(item), `${tag}:storage-received-delete`);

        if (schedule === 'missing-then-conflict-later') {
          const missing = await deliverBatch(t, db, [{ account_id: account, delete_after: deleteAfterSec, phase: 'purge' }], { now: purgeNowMs });
          assert.equal(missing.error, 'Account closure date missing', tag);
          assert.deepEqual(missing.acknowledged, [], tag);
          assert.deepEqual(await datesOf(), [null], tag);

          await purgeModerationAndInvitations(db, Date.parse('2100-01-01T00:00:00Z'));
          assert.deepEqual(await kept(), [item], `${tag}:undated-never-deleted`);

          const failedAck = await deliverBatch(
            t, db,
            [{ account_id: account, delete_after: deleteAfterSec, account_closed_at: closedSec, phase: 'purge' }],
            { now: purgeNowMs, ackStatus: 500 }
          );
          assert.equal(failedAck.error, 'Account closure acknowledgment failed', tag);
          assert.deepEqual(await datesOf(), [closedSec], tag);

          const conflict = Math.min(deleteAfterSec, closedSec + 86_400);
          const secondDate = conflict === closedSec ? closedSec - 86_400 : conflict;
          const retry = await deliverBatch(
            t, db,
            [{ account_id: account, delete_after: deleteAfterSec, account_closed_at: secondDate, phase: 'purge' }],
            { now: purgeNowMs }
          );
          assert.equal(retry.error, undefined, tag);
          assert.deepEqual(await datesOf(), [closedSec], `${tag}:first-date-preserved-against-conflict`);
        } else if (schedule === 'ack-fail-then-conflict-earlier') {
          const failedAck = await deliverBatch(
            t, db,
            [{ account_id: account, delete_after: deleteAfterSec, account_closed_at: closedSec, phase: 'purge' }],
            { now: purgeNowMs, ackStatus: 500 }
          );
          assert.equal(failedAck.error, 'Account closure acknowledgment failed', tag);

          const retryConflict = await deliverBatch(
            t, db,
            [{ account_id: account, delete_after: deleteAfterSec, account_closed_at: closedSec - 86_400, phase: 'purge' }],
            { now: purgeNowMs }
          );
          assert.equal(retryConflict.error, undefined, tag);
          assert.deepEqual(await datesOf(), [closedSec], `${tag}:earlier-conflict-ignored`);

          const redelivered = await deliverBatch(
            t, db,
            [{ account_id: account, delete_after: deleteAfterSec, phase: 'purge' }],
            { now: purgeNowMs }
          );
          assert.equal(redelivered.error, undefined, tag);
          assert.deepEqual(await datesOf(), [closedSec], `${tag}:redelivered-missing-keeps-date`);
        } else {
          const acked = await deliverBatch(
            t, db,
            [{ account_id: account, delete_after: deleteAfterSec, account_closed_at: closedSec, phase: 'purge' }],
            { now: purgeNowMs }
          );
          assert.equal(acked.error, undefined, tag);
          assert.deepEqual(await datesOf(), [closedSec], tag);
        }

        await db.prepare('DELETE FROM drive_entries WHERE account_id = ?').bind(staggeredAccount).run();
        const staggeredClose = closedSec + 2 * 86_400;
        const staggeredExpiryMs = plusThreeCalendarYearsMs(staggeredClose);
        assert.deepEqual(
          await deliverBatch(t, db, [{ account_id: staggeredAccount, delete_after: staggeredClose, account_closed_at: staggeredClose, phase: 'purge' }], { now: staggeredClose * 1000 }),
          { acknowledged: [{ id: '0'.padStart(43, 'e'), phase: 'purge' }] },
          tag
        );

        const historyPurgeAt = closedSec * 1000 + MAX_RECORD_AGE_MS;
        if (historyPurgeAt < expectedExpiryMs) {
          await purgeModerationAndInvitations(db, historyPurgeAt);
          assert.deepEqual(await kept(), [item], `${tag}:survives-1095d-in-1096d-calendar-span`);
        }

        await purgeModerationAndInvitations(db, expectedExpiryMs - 1);
        assert.deepEqual(await kept(), [item], `${tag}:kept-1ms-before-3-calendar-years`);
        const expired = await purgeModerationAndInvitations(db, expectedExpiryMs);
        assert.equal(expired.repeatInfringementsDeleted, 1, `${tag}:deleted-at-3-calendar-years`);
        assert.deepEqual(await kept(), [], `${tag}:gone-at-deadline`);
        assert.deepEqual(await kept(other), [openItem], `${tag}:open-account-untouched`);
        assert.deepEqual(await kept(staggeredAccount), [staggeredItem], `${tag}:staggered-account-untouched`);
        await purgeModerationAndInvitations(db, staggeredExpiryMs - 1);
        assert.deepEqual(await kept(staggeredAccount), [staggeredItem], `${tag}:staggered-kept-1ms-before`);
        assert.equal((await purgeModerationAndInvitations(db, staggeredExpiryMs)).repeatInfringementsDeleted, 1, `${tag}:staggered-expires-at-own-deadline`);
        assert.deepEqual(await kept(staggeredAccount), [], `${tag}:staggered-gone-at-own-deadline`);
        assert.deepEqual(await kept(other), [openItem], `${tag}:open-still-untouched`);
      }
    }
  }
});

test('multi-account batches isolate missing dates and validate the full batch before writing closures', async (t) => {
  const { db, file, moderate, kept, datesOf, reset } = await library(t);
  const aUndated = 'a'.repeat(64);
  const aDated = 'b'.repeat(64);
  const aNoRecords = 'c'.repeat(64);
  const aWindow = 'd'.repeat(64);
  const closed = seconds('2024-06-01T12:00:00Z');

  for (const undatedFirst of [true, false]) {
    await reset();
    const uItem = await file(aUndated);
    const dItem = await file(aDated);
    await moderate('file', uItem, 'copyright', true, aUndated);
    await moderate('file', dItem, 'copyright', true, aDated);
    await db.prepare('DELETE FROM drive_entries WHERE account_id IN (?, ?)').bind(aUndated, aDated).run();

    const undatedEvent: BatchDelivery = { id: 'u'.repeat(43), account_id: aUndated, delete_after: closed, phase: 'purge' };
    const others: BatchDelivery[] = [
      { id: 'd'.repeat(43), account_id: aDated, delete_after: closed, account_closed_at: closed, phase: 'purge' },
      { id: 'n'.repeat(43), account_id: aNoRecords, delete_after: closed, phase: 'purge' },
      { id: 'w'.repeat(43), account_id: aWindow, delete_after: closed + window, account_closed_at: closed, phase: 'window' }
    ];
    const batch = undatedFirst ? [undatedEvent, ...others] : [...others, undatedEvent];
    const result = await deliverBatch(t, db, batch, { now: closed * 1000 });

    assert.equal(result.error, 'Account closure date missing');
    assert.deepEqual(
      result.acknowledged.map(({ id }) => id).sort(),
      ['d'.repeat(43), 'n'.repeat(43), 'w'.repeat(43)]
    );
    assert.deepEqual(await datesOf(aUndated), [null]);
    assert.deepEqual(await datesOf(aDated), [closed]);
    assert.deepEqual(await kept(aUndated), [uItem]);
  }

  for (const badClosedAt of [null, 0, -1, 1.5, '2024-06-01', closed + 1]) {
    await reset();
    const valid = '1'.repeat(64);
    const invalid = '2'.repeat(64);
    const result = await deliverBatch(t, db, [
      { id: 'v'.repeat(43), account_id: valid, delete_after: closed, account_closed_at: closed, phase: 'purge' },
      { id: 'x'.repeat(43), account_id: invalid, delete_after: closed, account_closed_at: badClosedAt, phase: 'purge' }
    ], { now: closed * 1000 });
    assert.equal(result.error, 'Invalid account closure');
    assert.deepEqual(result.acknowledged, []);
    assert.equal(await db.prepare('SELECT 1 FROM drive_closures WHERE account_id = ?').bind(valid).first(), null);
  }

  assert.throws(() => parseCoreClosureBatch(null), /Invalid account closure batch/);
  assert.throws(() => parseCoreClosureBatch({ closures: [null] }), /Invalid account closure/);
});

test('post-purge-ack undated records are prevented under clock skew and in-flight share moderation', async (t) => {
  const { db, file, share, report, moderate, kept, datesOf } = await library(t);
  const f0 = await file();
  const f1 = await file();
  const s1 = await share(f1);
  await report(s1, 'copyright');
  await moderate('file', f0, 'copyright');
  await db.prepare('DELETE FROM drive_entries WHERE account_id = ?').bind(account).run();

  const nowSec = Math.floor(Date.now() / 1000);
  const skewedDeleteAfter = nowSec + 60;
  const earlyWorkerAhead = await deliverBatch(
    t, db,
    [{ account_id: account, delete_after: skewedDeleteAfter, account_closed_at: nowSec, phase: 'purge' }],
    { now: (skewedDeleteAfter + 60) * 1000 }
  );
  assert.deepEqual(earlyWorkerAhead, { acknowledged: [] }, 'purge defers even when scheduledTime is ahead of D1 clock');

  await moderate('share', s1, 'copyright');
  assert.deepEqual(await kept(), [f0, f1].sort());

  const acked = await deliverBatch(
    t, db,
    [{ account_id: account, delete_after: nowSec, account_closed_at: nowSec, phase: 'purge' }],
    { now: nowSec * 1000 }
  );
  assert.deepEqual(acked, { acknowledged: [{ id: '0'.padStart(43, 'e'), phase: 'purge' }] });
  assert.deepEqual(await datesOf(), [nowSec, nowSec]);

  const f2 = await file(other);
  const s2 = await share(f2, other);
  await report(s2, 'copyright');
  await db.prepare('DELETE FROM drive_entries WHERE account_id = ?').bind(other).run();
  const pastSec = Math.floor(Date.now() / 1000) - 5;
  assert.deepEqual(
    await deliverBatch(t, db, [{ account_id: other, delete_after: pastSec, account_closed_at: pastSec, phase: 'purge' }]),
    { acknowledged: [{ id: '0'.padStart(43, 'e'), phase: 'purge' }] }
  );
  const actionsBefore = await db.prepare('SELECT count(*) AS n FROM drive_abuse_actions WHERE account_id = ?').bind(other).first<number>('n');
  const originalNow = Date.now;
  Date.now = () => (pastSec - 10) * 1000;
  try {
    const staleInflight = await moderate('share', s2, 'copyright', true, other);
    assert.deepEqual(staleInflight, { changed: false, repeatInfringerCount: 0 });
  } finally {
    Date.now = originalNow;
  }
  assert.equal(
    await db.prepare('SELECT count(*) AS n FROM drive_abuse_actions WHERE account_id = ?').bind(other).first<number>('n'),
    actionsBefore,
    'in-flight pre-deadline JS clock cannot write moderation actions after purge ack'
  );
  assert.deepEqual(await kept(other), [], 'in-flight pre-deadline JS clock cannot insert after purge ack');

  await db.prepare('UPDATE drive_closures SET delete_after = ? WHERE account_id = ?').bind((nowSec + 60) * 1000, account).run();
  const sExtra = await share(crypto.randomUUID(), account);
  await moderate('share', sExtra, 'copyright', true, account);
  assert.deepEqual(await kept(), [f0, f1].sort(), 'already-dated account cannot accept a new undated record');
  assert.deepEqual(await datesOf(), [nowSec, nowSec]);

  await purgeModerationAndInvitations(db, plusThreeCalendarYearsMs(nowSec));
  assert.deepEqual(await kept(), [], 'all dated records expire cleanly with zero undated survivors');
});

test('deadline crossing between action and record statements never splits a copyright disable from its record', async (t) => {
  const { db, file, share, report, kept, datesOf } = await library(t);

  for (const [owner, scope] of [[account, 'file'], [other, 'share']] as const) {
    const item = await file(owner);
    const link = await share(item, owner);
    await report(link, 'copyright');
    const targetId = scope === 'file' ? item : link;

    const nowSec = Math.floor(Date.now() / 1000);
    await deliverBatch(
      t, db,
      [{ account_id: owner, delete_after: nowSec + 60, account_closed_at: nowSec, phase: 'window' }],
      { now: nowSec * 1000 }
    );

    const via = {
      prepare: (sql: string) => db.prepare(sql),
      async batch(statements: D1PreparedStatement[]) {
        assert.equal(statements.length, 3);
        const cross = db.prepare('UPDATE drive_closures SET delete_after = unixepoch() * 1000 WHERE account_id = ?').bind(owner);
        const [action, , record, notice] = await db.batch([statements[0], cross, statements[1], statements[2]]);
        return [action, record, notice];
      }
    } as unknown as D1Database;

    const result = await new Abuse(via).moderate(scope, owner, targetId, true, staff(), 'copyright');
    assert.deepEqual(result, { changed: true, repeatInfringerCount: 1 }, `${scope}: disable must commit with count 1`);
    assert.deepEqual(await kept(owner), [item], `${scope}: copyright record must commit with the disable`);

    await db.prepare('DELETE FROM drive_entries WHERE account_id = ?').bind(owner).run();
    const dueSec = Math.floor(Date.now() / 1000);
    assert.deepEqual(
      await deliverBatch(t, db, [{ account_id: owner, delete_after: dueSec, account_closed_at: nowSec, phase: 'purge' }], { now: dueSec * 1000 }),
      { acknowledged: [{ id: '0'.padStart(43, 'e'), phase: 'purge' }] },
      `${scope}: purge dates and acknowledges the record`
    );
    assert.deepEqual(await datesOf(owner), [nowSec], `${scope}: stored closure date matches Core`);

    const start = Date.now();
    await db.prepare('UPDATE drive_abuse_actions SET created_at = ? WHERE account_id = ?').bind(start, owner).run();
    await purgeModerationAndInvitations(db, start + MAX_RECORD_AGE_MS);
    assert.equal(
      await db.prepare('SELECT count(*) AS n FROM drive_abuse_actions WHERE account_id = ?').bind(owner).first('n'),
      0,
      `${scope}: moderation history purged at 1,095 days`
    );
    assert.deepEqual(await kept(owner), [item], `${scope}: record survives 1,095-day history purge`);
    const postPurgeCount = await new Abuse(db).moderate('account', owner, owner, true, staff());
    assert.deepEqual(postPurgeCount, { changed: false, repeatInfringerCount: 1 }, `${scope}: count survives history purge`);

    const expiryMs = plusThreeCalendarYearsMs(nowSec);
    await purgeModerationAndInvitations(db, expiryMs - 1);
    assert.deepEqual(await kept(owner), [item], `${scope}: record kept 1 ms before three calendar years`);
    assert.equal((await purgeModerationAndInvitations(db, expiryMs)).repeatInfringementsDeleted, 1, `${scope}: record expires at three calendar years`);
    assert.deepEqual(await kept(owner), [], `${scope}: record gone at three calendar years`);
  }

  const reusedOwner = 'c'.repeat(64);
  const reusedFile = await file(reusedOwner);
  const reusedShare = await share(reusedFile, reusedOwner);
  await report(reusedShare, 'copyright');
  const priorRequestId = crypto.randomUUID();
  const prior = await new Abuse(db).moderate('share', reusedOwner, reusedShare, true, staff(priorRequestId), 'other');
  assert.deepEqual(prior, { changed: true, repeatInfringerCount: 1 });
  assert.deepEqual(await kept(reusedOwner), []);
  const pastSec = Math.floor(Date.now() / 1000) - 5;
  const priorCreatedAt = (pastSec - 10) * 1000;
  await db.prepare('UPDATE drive_abuse_actions SET created_at = ? WHERE request_id = ?').bind(priorCreatedAt, priorRequestId).run();
  await db.prepare('DELETE FROM drive_entries WHERE account_id = ?').bind(reusedOwner).run();
  assert.deepEqual(
    await deliverBatch(t, db, [{ account_id: reusedOwner, delete_after: pastSec, account_closed_at: pastSec, phase: 'purge' }]),
    { acknowledged: [{ id: '0'.padStart(43, 'e'), phase: 'purge' }] }
  );
  const originalNow = Date.now;
  Date.now = () => priorCreatedAt;
  try {
    const postPurgeReused = await new Abuse(db).moderate('share', reusedOwner, reusedShare, true, staff(priorRequestId), 'copyright');
    assert.deepEqual(postPurgeReused, { changed: false, repeatInfringerCount: 1 });
  } finally {
    Date.now = originalNow;
  }
  assert.deepEqual(await kept(reusedOwner), [], 'reused requestId and stale JS clock cannot write a record after purge');

  const dedupOwner = 'd'.repeat(64);
  const dedupFile = await file(dedupOwner);
  const dedupShare = await share(dedupFile, dedupOwner);
  const nowSec = Math.floor(Date.now() / 1000);
  await deliverBatch(
    t, db,
    [{ account_id: dedupOwner, delete_after: nowSec + 60, account_closed_at: nowSec, phase: 'window' }],
    { now: nowSec * 1000 }
  );
  await new Abuse(db).moderate('file', dedupOwner, dedupFile, true, staff(), 'copyright');
  const viaDedup = {
    prepare: (sql: string) => db.prepare(sql),
    async batch(statements: D1PreparedStatement[]) {
      const cross = db.prepare('UPDATE drive_closures SET delete_after = unixepoch() * 1000 WHERE account_id = ?').bind(dedupOwner);
      const [action, , record] = await db.batch([statements[0], cross, statements[1]]);
      return [action, record];
    }
  } as unknown as D1Database;
  const dedupShareResult = await new Abuse(viaDedup).moderate('share', dedupOwner, dedupShare, true, staff(), 'copyright');
  assert.deepEqual(dedupShareResult, { changed: true, repeatInfringerCount: 1 }, 'deduplication holds across deadline crossing');
  assert.deepEqual(await kept(dedupOwner), [dedupFile]);
});
