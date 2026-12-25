import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { unstable_splitSqlQuery } from 'wrangler';
import { Abuse } from '../src/lib/server/abuse.ts';
import type { WorkerEnv } from '../src/lib/server/core.ts';
import { staffActor } from '../src/lib/server/operator.ts';
import { MAX_RECORD_AGE_MS, purgeModerationAndInvitations } from '../src/lib/server/retention.ts';

test('only a person signed in to the staff application is named as the operator', async (t) => {
  const issuer = 'https://drive-fixture.cloudflareaccess.com';
  const [{ publicKey, privateKey }, stranger] = await Promise.all([generateKeyPair('RS256'), generateKeyPair('RS256')]);
  const key = { ...await exportJWK(publicKey), kid: 'fixture', alg: 'RS256' };
  let reachable = true;
  t.mock.method(globalThis, 'fetch', async (url: string | URL) => {
    assert.equal(String(url), issuer + '/cdn-cgi/access/certs');
    return reachable ? Response.json({ keys: [key] }) : new Response(null, { status: 503 });
  });
  const person = { sub: 'staff-one', email: 'staff@example.test' };
  const token = (claims: Record<string, unknown> = person, {
    from = issuer, audience = 'drive-staff', expires = '5m', signer = privateKey
  } = {}) => new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'fixture' })
    .setIssuer(from).setAudience(audience).setIssuedAt().setExpirationTime(expires).sign(signer);
  const env = { DRIVE_STAFF_ACCESS_ISSUER: issuer, DRIVE_STAFF_ACCESS_AUD: 'drive-staff' } as WorkerEnv;
  const actor = (jwt?: string, configured = env) => staffActor(new Request('https://drive.example.test', {
    headers: jwt ? { 'cf-access-jwt-assertion': jwt } : {}
  }), configured);

  assert.equal(await actor(await token()), 'staff-one');
  for (const [name, jwt] of Object.entries({
    'no token': undefined,
    'a service token': await token({ sub: '', common_name: 'robot.access' }),
    'no email address': await token({ sub: 'staff-one' }),
    'another application': await token(person, { audience: 'other-app' }),
    'another team': await token(person, { from: 'https://elsewhere.cloudflareaccess.com' }),
    'an expired sign-in': await token(person, { expires: '-1s' }),
    'another signing key': await token(person, { signer: stranger.privateKey })
  })) assert.equal(await actor(jwt), null, name);
  assert.equal(await actor(await token(), {} as WorkerEnv), null, 'staff sign-in is not configured');
  reachable = false;
  assert.equal(await actor(await token()), null, 'the signing keys cannot be read');
});

test('every report read names its reader, and a read that cannot be recorded shows nothing', async (t) => {
  const local = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: 'export default {}', d1Databases: ['DRIVE_LIBRARY']
  }));
  t.after(() => local.dispose());
  const db = await local.getD1Database('DRIVE_LIBRARY') as unknown as D1Database;
  const migrations = new URL('../migrations/', import.meta.url);
  for (const migration of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    await db.batch(unstable_splitSqlQuery(readFileSync(new URL(migration, migrations), 'utf8')).map(sql => db.prepare(sql)));
  }
  const account = 'a'.repeat(64);
  await db.batch([
    db.prepare("INSERT INTO drive_shares (id, key_hash, account_id, file_id, expires_at) VALUES ('link', 'hash', ?, 'file', 1)").bind(account),
    ...Array.from({ length: 52 }, (_, n) => db.prepare(`INSERT INTO drive_abuse_reports (request_id, share_id, reason, created_at)
      VALUES (?, 'link', 'other', ?)`).bind('report-' + n, Date.now()))
  ]);
  const abuse = new Abuse(db);
  const entries = async (requestId: string) => (await db.prepare(`SELECT actor, operation, report_id AS report
    FROM drive_staff_access WHERE request_id = ? ORDER BY report_id`).bind(requestId).all()).results;

  const listed = await abuse.inbox(null, { actor: 'staff-one', requestId: 'list' });
  assert.equal(listed.length, 50);
  assert.deepEqual(await entries('list'), listed.map(({ requestId }) => requestId).sort()
    .map((report) => ({ actor: 'staff-one', operation: 'read', report })), 'exactly the reports shown');
  assert.equal((await abuse.inbox('report-7', { actor: 'staff-two', requestId: 'act' }, 'moderate'))[0].accountId, account);
  assert.deepEqual(await entries('act'), [{ actor: 'staff-two', operation: 'moderate', report: 'report-7' }]);
  assert.deepEqual(await abuse.inbox('absent', { actor: 'staff-two', requestId: 'miss' }), []);
  assert.deepEqual(await entries('miss'), [{ actor: 'staff-two', operation: 'read', report: null }]);

  const start = Date.now();
  await db.prepare('UPDATE drive_staff_access SET created_at = ?').bind(start).run();
  assert.equal((await purgeModerationAndInvitations(db, start + MAX_RECORD_AGE_MS - 1)).staffAccessDeleted, 0);
  assert.equal((await purgeModerationAndInvitations(db, start + MAX_RECORD_AGE_MS)).staffAccessDeleted, 52);

  await db.prepare('DROP TABLE drive_staff_access').run();
  await assert.rejects(abuse.inbox(null, { actor: 'staff-one', requestId: 'unrecorded' }), /drive_staff_access/);
});
