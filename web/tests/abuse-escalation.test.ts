import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { unstable_splitSqlQuery } from 'wrangler';
import { Abuse } from '../src/lib/server/abuse.ts';
import type { WorkerEnv } from '../src/lib/server/core.ts';
import { receiveCoreClosures } from '../src/lib/server/core-closures.ts';
import { Library } from '../src/lib/server/library.ts';
import { purgeExpired, RETENTION_MS } from '../src/lib/server/lifecycle.ts';
import { MAX_RECORD_AGE_MS, purgeModerationAndInvitations } from '../src/lib/server/retention.ts';
import { Signals } from '../src/lib/server/signals.ts';
import { Storage } from '../src/lib/server/storage.ts';
import type { TransferUpload } from '../src/lib/server/transfer-upload.ts';

async function setup(t: TestContext) {
  const local = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: 'export default {}', d1Databases: ['DRIVE_LIBRARY']
  }));
  t.after(() => local.dispose());
  const db = await local.getD1Database('DRIVE_LIBRARY') as unknown as D1Database;
  const migrations = new URL('../migrations/', import.meta.url);
  for (const migration of readdirSync(migrations).filter((name) => name.endsWith('.sql')).sort()) {
    await db.batch(unstable_splitSqlQuery(readFileSync(new URL(migration, migrations), 'utf8')).map((sql) => db.prepare(sql)));
  }
  const objects = new Set<string>();
  const storage = new Storage({
    async fetch(input: RequestInfo | URL, init?: RequestInit) {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (init?.method === 'DELETE') objects.delete(url.pathname.replace(/^\/objects\//, ''));
      return Response.json(null);
    }
  } as unknown as Fetcher);
  const uploads = {} as DurableObjectNamespace<TransferUpload>;
  const sweep = (now: number) => purgeExpired(db, storage, uploads, now);
  return { db, objects, sweep, abuse: new Abuse(db) };
}

test('preservation holds keep escalated evidence past Trash expiry, closure purge, and shared-object cleanup', async (t) => {
  const { db, objects, sweep, abuse } = await setup(t);
  const account = 'a'.repeat(64);
  const neighbor = 'b'.repeat(64);
  const heldFile = crypto.randomUUID();
  const heldCopy = crypto.randomUUID();
  const normalTrash = crypto.randomUUID();
  const neighborTrash = crypto.randomUUID();
  const claimedFile = crypto.randomUUID();
  const sharedKey = 'shared-object-key';
  const trashedAt = Date.now();
  const afterTrash = trashedAt + RETENTION_MS + 1;
  const deleteAfter = trashedAt + 2 * RETENTION_MS;

  for (const key of [sharedKey, normalTrash, neighborTrash, claimedFile]) objects.add(key);
  await db.batch([
    db.prepare(`INSERT INTO drive_entries (account_id, id, name, kind, size, added_at, modified_at, object_key, trash_root, trashed_at)
      VALUES (?1, ?2, 'evidence-secret-name.bin', 'file', 10, 1, 1, ?3, ?2, ?4)`).bind(account, heldFile, sharedKey, trashedAt),
    db.prepare(`INSERT INTO drive_entries (account_id, id, name, kind, size, added_at, modified_at, object_key, trash_root, trashed_at)
      VALUES (?1, ?2, 'copy.bin', 'file', 10, 2, 2, ?2, ?2, ?3)`).bind(account, heldCopy, trashedAt),
    db.prepare('UPDATE drive_entries SET object_key = ?3 WHERE account_id = ?1 AND id = ?2').bind(account, heldCopy, sharedKey),
    db.prepare(`INSERT INTO drive_entries (account_id, id, name, kind, size, added_at, modified_at, object_key, trash_root, trashed_at)
      VALUES (?1, ?2, 'normal.bin', 'file', 5, 3, 3, ?2, ?2, ?3)`).bind(account, normalTrash, trashedAt),
    db.prepare(`INSERT INTO drive_entries (account_id, id, name, kind, size, added_at, modified_at, object_key, trash_root, trashed_at)
      VALUES (?1, ?2, 'neighbor.bin', 'file', 5, 4, 4, ?2, ?2, ?3)`).bind(neighbor, neighborTrash, trashedAt),
    db.prepare(`INSERT INTO drive_entries (account_id, id, name, kind, size, added_at, modified_at, object_key, purge_attempt_at)
      VALUES (?1, ?2, 'late-hold.bin', 'file', 5, 5, 5, ?2, ?3)`).bind(account, claimedFile, trashedAt),
    db.prepare('INSERT INTO drive_closures (account_id, delete_after) VALUES (?1, ?2)').bind(account, deleteAfter)
  ]);

  // Direct escalation with no reportId on a real Core account ID.
  const staff = { actor: 'staff-oncall', requestId: crypto.randomUUID() };
  await abuse.recordStaffAccess(staff, 'moderate', null);
  assert.deepEqual(await abuse.moderate('file', account, heldFile, true, staff, 'child-safety'), { changed: true, repeatInfringerCount: 1 });
  assert.deepEqual(await abuse.setHold(account, heldFile, true, staff), { preserved: true });
  assert.deepEqual(await abuse.setHold(account, claimedFile, true, staff), { preserved: true });
  assert.equal(await abuse.setHold(account, crypto.randomUUID(), true, staff), null);

  // Confirm child-safety default suppressed member notice, while staff audit recorded report_id NULL.
  assert.equal(await db.prepare('SELECT count(*) FROM drive_member_notices').first('count(*)'), 0);
  assert.deepEqual(await db.prepare('SELECT actor, operation, report_id FROM drive_staff_access WHERE request_id = ?')
    .bind(staff.requestId).first(), { actor: 'staff-oncall', operation: 'moderate', report_id: null });

  // Run sweep past Trash expiry: held files and shared object survive; normal Trash and neighbor Trash go.
  await sweep(afterTrash);
  assert.ok(objects.has(sharedKey), 'shared object must stay while held copy exists');
  assert.ok(objects.has(claimedFile), 'hold placed after purge_attempt_at must block deletion');
  assert.equal(objects.has(normalTrash), false);
  assert.equal(objects.has(neighborTrash), false);

  // Account closure purge stays unacknowledged while held files remain.
  let acks = 0;
  const fetchMock = t.mock.method(globalThis, 'fetch', async (url: URL) => {
    if (url.pathname.endsWith('/ack')) {
      acks++;
      return new Response(null, { status: 204 });
    }
    return Response.json({ closures: [{
      id: 'c'.repeat(43), account_id: account, phase: 'purge',
      delete_after: Math.floor(deleteAfter / 1000), account_closed_at: Math.floor(trashedAt / 1000)
    }] });
  });
  const env = {
    DRIVE_LIFECYCLE_ENABLED: 'true', DRIVE_CORE_ISSUER: 'https://account.example.test', DRIVE_CORE_CLOSURE_KEY: 'k'.repeat(43)
  } as WorkerEnv;
  await sweep(deleteAfter);
  const deferred = await receiveCoreClosures(env, db, new Signals(), deleteAfter);
  await deferred?.();
  assert.equal(acks, 0, 'closure purge must not acknowledge while evidence is held');
  assert.ok(objects.has(sharedKey));
  assert.ok(objects.has(claimedFile));

  // Lifting both holds lets purge finish and closure acknowledge with tombstone 0.
  assert.deepEqual(await abuse.setHold(account, heldFile, false, staff), { preserved: false });
  assert.deepEqual(await abuse.setHold(account, claimedFile, false, staff), { preserved: false });
  await sweep(deleteAfter + 1);
  assert.equal(objects.size, 0);
  await db.prepare('UPDATE drive_closures SET delete_after = ? WHERE account_id = ?').bind(Date.now() - 2000, account).run();
  const finished = await receiveCoreClosures(env, db, new Signals(), deleteAfter + 1);
  await finished?.();
  assert.equal(acks, 1);
  assert.equal(await db.prepare('SELECT delete_after FROM drive_closures WHERE account_id = ?').bind(account).first('delete_after'), 0);
  fetchMock.mock.restore();
});

test('member notices deliver idempotently without content, show in-app on My files, and respect retention', async (t) => {
  const { db, abuse } = await setup(t);
  const account = 'c'.repeat(64);
  const fileId = crypto.randomUUID();
  const normalFileId = crypto.randomUUID();
  await db.batch([
    db.prepare(`INSERT INTO drive_entries (account_id, id, name, kind, size, added_at, modified_at, object_key)
      VALUES (?1, ?2, 'PrivateTitle.pdf', 'file', 42, 2, 2, ?2)`).bind(account, fileId),
    db.prepare(`INSERT INTO drive_entries (account_id, id, name, kind, size, added_at, modified_at, object_key)
      VALUES (?1, ?2, 'Normal.pdf', 'file', 12, 1, 1, ?2)`).bind(account, normalFileId)
  ]);

  const actionId = crypto.randomUUID();
  assert.deepEqual(await abuse.moderate('file', account, fileId, true, { actor: 'staff-a', requestId: actionId }, 'copyright'),
    { changed: true, repeatInfringerCount: 1 });
  // Duplicate no-op does not queue a second notice.
  assert.deepEqual(await abuse.moderate('file', account, fileId, true, { actor: 'staff-a', requestId: crypto.randomUUID() }, 'copyright'),
    { changed: false, repeatInfringerCount: 1 });
  assert.equal(await db.prepare('SELECT count(*) FROM drive_member_notices').first('count(*)'), 1);

  // In-app Library.list() surfaces moderated: true only on the disabled file.
  const listed = await new Library(db, account).list(null);
  assert.equal(listed.ok, true);
  if (listed.ok) {
    const byId = new Map(listed.value.entries.map((entry) => [entry.id, entry]));
    const disabled = byId.get(fileId);
    const normal = byId.get(normalFileId);
    assert.equal(disabled?.kind === 'file' ? disabled.moderated : undefined, true);
    assert.equal(normal?.kind === 'file' && 'moderated' in normal, false);
  }

  // First webhook attempt fails (503) and stays queued; retry succeeds with no filename or content.
  const delivered: { body: Record<string, unknown>; key: string | null }[] = [];
  let failOnce = true;
  t.mock.method(globalThis, 'fetch', async (_url: URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    if (failOnce) {
      failOnce = false;
      return new Response(null, { status: 503 });
    }
    delivered.push({ body, key: new Headers(init?.headers).get('idempotency-key') });
    return new Response(null, { status: 204 });
  });
  const now = Date.now();
  await abuse.notifyMembers(new URL('https://notice.example.test/member'), 'secret', now);
  assert.equal(await db.prepare('SELECT notified_at FROM drive_member_notices WHERE request_id = ?').bind(actionId).first('notified_at'), null);
  await abuse.notifyMembers(new URL('https://notice.example.test/member'), 'secret', now + 60_000);
  assert.ok(await db.prepare('SELECT notified_at FROM drive_member_notices WHERE request_id = ?').bind(actionId).first('notified_at'));
  assert.deepEqual(delivered, [{
    key: actionId,
    body: { event: 'drive_member_notice', requestId: actionId, accountId: account, target: 'file', targetId: fileId, disabled: true }
  }]);
  assert.equal(JSON.stringify(delivered).includes('PrivateTitle'), false);

  // Retention purges member notices and invite audit records at exactly 1,095 days.
  const start = Date.now();
  await db.prepare('UPDATE drive_member_notices SET created_at = ?').bind(start).run();
  await db.prepare(`INSERT INTO drive_invite_audit (actor, operation, invitation_id, request_id, created_at)
    VALUES ('staff-a', 'issue', 'inv-1', 'req-1', ?)`).bind(start).run();
  assert.deepEqual(
    await purgeModerationAndInvitations(db, start + MAX_RECORD_AGE_MS - 1).then((r) => [r.memberNoticesDeleted, r.inviteAuditDeleted]),
    [0, 0]
  );
  assert.deepEqual(
    await purgeModerationAndInvitations(db, start + MAX_RECORD_AGE_MS).then((r) => [r.memberNoticesDeleted, r.inviteAuditDeleted]),
    [1, 1]
  );
});

test('restoring an older D1 snapshot without account_closed_at holds purge until dates are reapplied', async (t) => {
  const { db } = await setup(t);
  const account = 'd'.repeat(64);
  const closedAt = Date.parse('2026-02-01T00:00:00Z');
  const deleteAfter = closedAt + RETENTION_MS;
  await db.batch([
    db.prepare('INSERT INTO drive_closures (account_id, delete_after) VALUES (?1, ?2)').bind(account, deleteAfter),
    db.prepare('INSERT INTO drive_repeat_infringements (account_id, item_id, account_closed_at) VALUES (?1, ?2, NULL)')
      .bind(account, crypto.randomUUID())
  ]);

  let acks = 0;
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    if (url.pathname.endsWith('/ack')) {
      acks++;
      return new Response(null, { status: 204 });
    }
    // After a prior purge, Core no longer includes account_closed_at.
    return Response.json({ closures: [{
      id: 'r'.repeat(43), account_id: account, phase: 'purge', delete_after: Math.floor(deleteAfter / 1000)
    }] });
  });
  const env = {
    DRIVE_LIFECYCLE_ENABLED: 'true', DRIVE_CORE_ISSUER: 'https://account.example.test', DRIVE_CORE_CLOSURE_KEY: 'k'.repeat(43)
  } as WorkerEnv;

  const held = await receiveCoreClosures(env, db, new Signals(), deleteAfter);
  await assert.rejects(() => held!(), /Account closure date missing/);
  assert.equal(acks, 0);
  assert.equal(await db.prepare('SELECT delete_after FROM drive_closures WHERE account_id = ?').bind(account).first('delete_after'), deleteAfter);

  // Reapply account_closed_at from pre-restore export, then retry poll.
  await db.prepare('UPDATE drive_repeat_infringements SET account_closed_at = ?2 WHERE account_id = ?1 AND account_closed_at IS NULL')
    .bind(account, Math.floor(closedAt / 1000)).run();
  const resolved = await receiveCoreClosures(env, db, new Signals(), deleteAfter);
  await resolved?.();
  assert.equal(acks, 1);
  assert.equal(await db.prepare('SELECT delete_after FROM drive_closures WHERE account_id = ?').bind(account).first('delete_after'), 0);

  // Repeat-infringer record survives until exactly 3 calendar years after closedAt.
  const threeYears = Date.parse('2029-02-01T00:00:00Z');
  assert.equal((await purgeModerationAndInvitations(db, threeYears - 1)).repeatInfringementsDeleted, 0);
  assert.equal((await purgeModerationAndInvitations(db, threeYears)).repeatInfringementsDeleted, 1);
});
