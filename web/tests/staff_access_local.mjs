import assert from 'node:assert/strict';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

const origin = 'https://drive.example.test';
const issuer = 'https://drive-fixture.cloudflareaccess.com';
const { publicKey, privateKey } = await generateKeyPair('RS256');
const key = { ...await exportJWK(publicKey), kid: 'fixture', alg: 'RS256' };

const inviteKey = 'i'.repeat(43);

// The built Worker configured as a real site: shared sign-in, no preview keys, abuse handling on.
export const realSite = (web, operatorKey) => ({
  ...web, name: 'real-site',
  bindings: {
    DRIVE_CORE_SSO_ENABLED: 'true', DRIVE_CORE_ISSUER: 'https://account.example.test', DRIVE_CORE_APP_ORIGIN: origin,
    DRIVE_CORE_CLIENT_ID: 'drive-test', DRIVE_CORE_CLOSURE_KEY: 'k'.repeat(43), DRIVE_LIFECYCLE_ENABLED: 'true',
    DRIVE_INVITE_OPERATOR_KEY: inviteKey,
    DRIVE_ABUSE_ENABLED: 'true', DRIVE_ABUSE_OPERATOR_KEY: operatorKey,
    DRIVE_STAFF_ACCESS_ISSUER: issuer, DRIVE_STAFF_ACCESS_AUD: 'drive-staff'
  },
  durableObjects: { ...web.durableObjects, DRIVE_CORE_SESSIONS: { className: 'CoreSession', useSQLite: true } },
  outboundService: ({ url }) => {
    assert.equal(url, issuer + '/cdn-cgi/access/certs');
    return Response.json({ keys: [key] });
  }
});

export async function proveStaffAccess({ db, runtime, operatorKey }) {
  const account = 'a'.repeat(64);
  const [file, link, report] = Array.from({ length: 3 }, () => crypto.randomUUID());
  await db.batch([
    db.prepare(`INSERT INTO drive_entries (account_id, id, name, kind, size, added_at, modified_at, object_key)
      VALUES (?1, ?2, 'Reported.txt', 'file', 1, 1, 1, ?2)`).bind(account, file),
    db.prepare('INSERT INTO drive_shares (id, key_hash, account_id, file_id, expires_at) VALUES (?, ?, ?, ?, ?)')
      .bind(link, link, account, file, Date.now() + 60_000),
    db.prepare("INSERT INTO drive_abuse_reports (request_id, share_id, reason, created_at) VALUES (?, ?, 'copyright', ?)")
      .bind(report, link, Date.now())
  ]);
  const site = await runtime.getWorker('real-site');
  const signIn = (sub, audience = 'drive-staff') => new SignJWT({ sub, email: sub + '@example.test' })
    .setProtectedHeader({ alg: 'RS256', kid: 'fixture' }).setIssuer(issuer).setAudience(audience)
    .setIssuedAt().setExpirationTime('5m').sign(privateKey);
  const send = async (jwt, body) => {
    const response = await site.fetch(`${origin}/api/operator/abuse${body ? '' : '?report=' + report}`, {
      method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
      headers: {
        accept: 'application/json', 'content-type': 'application/json', authorization: 'Bearer ' + operatorKey,
        ...(jwt ? { 'cf-access-jwt-assertion': jwt } : {})
      }
    });
    return { status: response.status, id: response.headers.get('x-request-id'), body: await response.json() };
  };
  const rows = async (sql) => (await db.prepare(sql).bind(report, account).all()).results;
  const reads = () => rows('SELECT actor, operation, request_id AS id FROM drive_staff_access WHERE report_id = ?1 AND ?2 IS NOT NULL ORDER BY seq');
  const actions = () => rows('SELECT actor, disabled, request_id AS id FROM drive_abuse_actions WHERE account_id = ?2 AND ?1 IS NOT NULL ORDER BY seq');

  for (const jwt of [undefined, await signIn('staff-one', 'other-app')]) {
    const refused = await send(jwt);
    assert.equal(refused.status, 404, 'The shared key alone read a member report');
    assert.equal(refused.body.reports, undefined);
    assert.equal((await send(jwt, { target: 'file', reportId: report, disabled: true })).status, 404);
  }
  assert.deepEqual([await reads(), await actions()], [[], []]);

  const [one, two] = [await signIn('staff-one'), await signIn('staff-two')];
  const read = await send(one);
  assert.equal(read.body.reports[0].accountId, account);
  const disable = await send(two, { target: 'file', reportId: report, disabled: true });
  assert.deepEqual([disable.status, disable.body.changed], [200, true]);
  const repeat = await send(one, { target: 'file', reportId: report, disabled: true });
  assert.deepEqual([repeat.status, repeat.body.changed], [200, false]);
  assert.deepEqual(await actions(), [{ actor: 'staff-two', disabled: 1, id: disable.id }]);
  assert.deepEqual(await reads(), [
    { actor: 'staff-one', operation: 'read', id: read.id },
    { actor: 'staff-two', operation: 'moderate', id: disable.id },
    { actor: 'staff-one', operation: 'moderate', id: repeat.id }
  ], 'A request that changes nothing is recorded too');

  // Direct escalation without reportId on a real Core account ID with evidence hold.
  const hold = await send(two, { target: 'file', accountId: account, id: file, disabled: true, preserve: true, notifyMember: false });
  assert.deepEqual([hold.status, hold.body.preserved], [200, true]);
  assert.equal(await db.prepare('SELECT actor FROM drive_preservation_holds WHERE account_id = ? AND file_id = ?')
    .bind(account, file).first('actor'), 'staff-two');
  const directAudit = await db.prepare('SELECT actor, operation, report_id FROM drive_staff_access WHERE request_id = ?')
    .bind(hold.id).first();
  assert.deepEqual(directAudit, { actor: 'staff-two', operation: 'moderate', report_id: null });
  const lift = await send(one, { target: 'file', accountId: account, id: file, disabled: false, preserve: false, notifyMember: false });
  assert.deepEqual([lift.status, lift.body.preserved], [200, false]);
  assert.equal(await db.prepare('SELECT count(*) FROM drive_preservation_holds').first('count(*)'), 0);

  // Direct account-level escalation on a real 64-hex Core account ID (and mismatched id rejection).
  const mismatch = await send(two, { target: 'account', accountId: account, id: 'b'.repeat(64), disabled: true, notifyMember: false });
  assert.equal(mismatch.status, 400);
  const disableAccount = await send(two, { target: 'account', accountId: account, id: account, disabled: true, notifyMember: false });
  assert.deepEqual([disableAccount.status, disableAccount.body.changed], [200, true]);
  const enableAccount = await send(one, { target: 'account', accountId: account, id: account, disabled: false, notifyMember: false });
  assert.deepEqual([enableAccount.status, enableAccount.body.changed], [200, true]);

  // Invite operator route requires personal staff sign-in and records every issue/revoke.
  const callInvite = async (method, jwt, body) => {
    const response = await site.fetch(`${origin}/api/operator/invites`, {
      method, body: JSON.stringify(body),
      headers: {
        accept: 'application/json', 'content-type': 'application/json', authorization: 'Bearer ' + inviteKey,
        ...(jwt ? { 'cf-access-jwt-assertion': jwt } : {})
      }
    });
    return { status: response.status, id: response.headers.get('x-request-id'), body: await response.json() };
  };
  assert.equal((await callInvite('POST', undefined, { expiresInSeconds: 3600 })).status, 404);
  const issued = await callInvite('POST', one, { expiresInSeconds: 3600 });
  assert.equal(issued.status, 201);
  const revoked = await callInvite('DELETE', two, { id: issued.body.id });
  assert.equal(revoked.status, 200);
  const inviteAudit = (await db.prepare('SELECT actor, operation, invitation_id AS id, request_id AS requestId FROM drive_invite_audit ORDER BY seq').all()).results;
  assert.deepEqual(inviteAudit, [
    { actor: 'staff-one', operation: 'issue', id: issued.body.id, requestId: issued.id },
    { actor: 'staff-two', operation: 'revoke', id: issued.body.id, requestId: revoked.id }
  ]);
  console.log('Staff reads and actions on a real site name the person, and the shared key alone is refused.');
}
