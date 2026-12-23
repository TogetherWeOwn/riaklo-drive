import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import type { WorkerEnv } from '../src/lib/server/core.ts';
import { receiveCoreClosures } from '../src/lib/server/core-closures.ts';
import { Abuse } from '../src/lib/server/abuse.ts';
import { MAX_RECORD_AGE_MS, purgeModerationAndInvitations } from '../src/lib/server/retention.ts';
import { claimDriveSeat, invitationProof, issueInvitation } from '../src/lib/server/invitations.ts';
import { Signals } from '../src/lib/server/signals.ts';

test('Drive records closure windows with sign-in paused and acknowledges purge after deletion', async (t) => {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  const migrations = new URL('../migrations/', import.meta.url);
  for (const migration of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(new URL(migration, migrations), 'utf8'));
  }
  sqlite.exec('PRAGMA foreign_keys = ON');
  const db = {
    prepare(sql: string) {
      return {
        bind(...args: SQLInputValue[]) {
          return {
            first(column?: string) {
              const row = sqlite.prepare(sql).get(...args);
              return column ? row?.[column] : row;
            },
            run() { return { meta: sqlite.prepare(sql).run(...args) }; }
          };
        }
      };
    },
    async batch(statements: { run(): unknown }[]) {
      return statements.map(statement => statement.run());
    }
  } as unknown as D1Database;

  const account = 'a'.repeat(64);
  const invite = await issueInvitation(db, 3600);
  assert.ok(invite);
  const proof = await invitationProof(invite.code);
  const pending = await issueInvitation(db, 3600, account);
  const unassigned = await issueInvitation(db, 3600);
  assert.ok(pending && unassigned);
  assert.deepEqual(await claimDriveSeat(db, 'b'.repeat(64), false, await invitationProof(pending.code)),
    { ok: false, problem: 'inviteInvalid' });
  assert.deepEqual(await claimDriveSeat(db, account, false, proof), { ok: true, value: null });
  const entry = '00000000-0000-4000-8000-000000000001';
  const cutoff = Math.floor(Date.now() / 1000) + 30 * 86400;
  sqlite.prepare(`
    INSERT INTO drive_entries (account_id, id, name, kind, size, added_at, modified_at, object_key)
    VALUES (?, ?, 'Synthetic file', 'file', 1, 1, 1, 'fixture-object')
  `).run(account, entry);

  const share = sqlite.prepare('INSERT INTO drive_shares (id, key_hash, account_id, file_id, expires_at) VALUES (?, ?, ?, ?, ?)');
  share.run('reported', 'hash', account, entry, cutoff);
  share.run('moderated', 'hash', account, entry, cutoff);
  share.run('unreported', 'hash', account, entry, cutoff);
  sqlite.prepare(`
    INSERT INTO drive_abuse_reports (request_id, share_id, reason, created_at)
    VALUES ('report', 'reported', 'child-safety', 1)
  `).run();
  sqlite.prepare(`
    INSERT INTO drive_abuse_actions (target, account_id, target_id, disabled, actor, request_id, created_at)
    VALUES ('share', ?, 'moderated', 1, 'moderator', 'action', 1)
  `).run(account);
  sqlite.prepare('INSERT INTO drive_repeat_infringements VALUES (?, ?)').run(account, entry);

  const env = {
    DRIVE_CORE_SSO_ENABLED: 'false', DRIVE_LIFECYCLE_ENABLED: 'true',
    DRIVE_CORE_ISSUER: 'https://account.example.test', DRIVE_CORE_CLOSURE_KEY: 'k'.repeat(43)
  } as WorkerEnv;
  const delivery = { id: 'e'.repeat(43), account_id: account, delete_after: cutoff, phase: 'window' };
  const acknowledgments: string[] = [];
  const fetch = t.mock.method(globalThis, 'fetch', async (url: URL, init?: RequestInit) => {
    assert.equal(url.origin, env.DRIVE_CORE_ISSUER);
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer ' + env.DRIVE_CORE_CLOSURE_KEY);
    if (url.pathname === '/api/v1/account-closures') return Response.json({ closures: [delivery] });
    assert.equal(url.pathname, '/api/v1/account-closures/ack');
    const body = init?.body as URLSearchParams;
    assert.equal(body.get('id'), delivery.id);
    assert.equal(body.get('phase'), delivery.phase);
    assert.equal(sqlite.prepare('SELECT delete_after FROM drive_closures WHERE account_id = ?')
      .get(account)?.delete_after, cutoff * 1000);
    if (delivery.phase === 'purge') {
      const findInvite = sqlite.prepare('SELECT id FROM drive_invitations WHERE id = ?');
      assert.equal(findInvite.get(invite.id), undefined);
      assert.equal(findInvite.get(pending.id), undefined);
      assert.equal(findInvite.get(unassigned.id)?.id, unassigned.id);
      assert.equal(sqlite.prepare('SELECT 1 FROM drive_usage WHERE account_id = ?').get(account), undefined);
      assert.deepEqual(sqlite.prepare('SELECT id FROM drive_shares ORDER BY id').all().map(row => row.id), ['moderated', 'reported']);
      assert.equal(sqlite.prepare('SELECT notified_at FROM drive_abuse_reports WHERE request_id = ?')
        .get('report')?.notified_at, null);
      assert.equal(sqlite.prepare('SELECT disabled FROM drive_abuse_actions WHERE request_id = ?')
        .get('action')?.disabled, 1);
    }
    acknowledgments.push(delivery.phase);
    return new Response(null, { status: 204 });
  });
  const poll = (configured = env) => receiveCoreClosures(configured, db, new Signals());
  assert.equal(await poll({ ...env, DRIVE_LIFECYCLE_ENABLED: 'false' }), undefined);
  assert.equal(fetch.mock.callCount(), 0);

  const announce = await poll();
  assert.ok(announce);
  await announce();
  assert.deepEqual(acknowledgments, ['window']);
  delivery.phase = 'purge';
  const defer = await poll();
  assert.ok(defer);
  await defer();
  assert.deepEqual(acknowledgments, ['window']);

  sqlite.prepare('DELETE FROM drive_entries WHERE account_id = ?').run(account);
  const confirm = await poll();
  assert.ok(confirm);
  await confirm();
  assert.deepEqual(acknowledgments, ['window', 'purge']);
  const infringements = sqlite.prepare('SELECT item_id FROM drive_repeat_infringements WHERE account_id = ?');
  assert.equal(infringements.get(account)?.item_id, entry, 'account purge keeps the record until its own deadline');
  assert.deepEqual(await claimDriveSeat(db, account, false), { ok: false, problem: 'inviteRequired' });
  assert.deepEqual(await claimDriveSeat(db, 'b'.repeat(64), false, proof), { ok: false, problem: 'inviteInvalid' });
  assert.equal(await issueInvitation(db, 3600, account), undefined);

  const expired = await issueInvitation(db, 3600);
  assert.ok(expired);
  sqlite.prepare('UPDATE drive_invitations SET expires_at = 1 WHERE id = ?').run(expired.id);
  const recent = Date.now();
  const restricted = 'c'.repeat(64);
  share.run('recent', 'hash', restricted, entry, recent + 60_000);
  sqlite.prepare(`
    INSERT INTO drive_entries (account_id, id, name, kind, size, added_at, modified_at, object_key)
    VALUES (?, ?, 'Restricted file', 'file', 1, 1, 1, 'restricted-object')
  `).run(restricted, entry);
  const oldAction = sqlite.prepare(`
    INSERT INTO drive_abuse_actions (target, account_id, target_id, disabled, actor, request_id, created_at)
    VALUES (?, ?, ?, 1, 'operator', ?, ?)
  `);
  for (const [target, targetId] of [['account', restricted], ['file', entry], ['share', 'recent']]) {
    oldAction.run(target, restricted, targetId, target + '-old', recent - MAX_RECORD_AGE_MS);
  }
  sqlite.prepare(`
    INSERT INTO drive_abuse_reports (request_id, share_id, reason, created_at)
    VALUES ('recent-report', 'recent', 'other', ?)
  `).run(recent);
  sqlite.prepare('UPDATE drive_closures SET delete_after = 1 WHERE account_id = ?').run(account);
  await purgeModerationAndInvitations(db, recent);
  assert.equal(infringements.get(account), undefined);
  assert.deepEqual(sqlite.prepare('SELECT request_id FROM drive_abuse_reports').all().map(row => row.request_id), ['recent-report']);
  assert.deepEqual(sqlite.prepare('SELECT request_id FROM drive_abuse_actions').all(), []);
  assert.deepEqual(sqlite.prepare('SELECT id FROM drive_shares').all().map(row => row.id), ['recent']);
  assert.deepEqual(sqlite.prepare('SELECT id FROM drive_invitations').all().map(row => row.id), [unassigned.id]);
  const restrictions = () => sqlite.prepare('SELECT target FROM drive_disabled ORDER BY target').all().map(row => row.target);
  assert.deepEqual(restrictions(), ['account', 'file', 'share']);
  assert.ok((await new Abuse(db).moderate('account', restricted, restricted, false, 'new-enable'))?.changed);
  assert.deepEqual(restrictions(), ['file', 'share']);
  sqlite.prepare('DELETE FROM drive_entries WHERE account_id = ? AND id = ?').run(restricted, entry);
  assert.deepEqual(restrictions(), ['share']);
});
