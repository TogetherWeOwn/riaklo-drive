import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { unstable_splitSqlQuery } from 'wrangler';
import { Abuse } from '../src/lib/server/abuse.ts';
import { claimDriveSeat, hasActiveDriveSeat, hasDriveSeat, invitationProof, issueInvitation, revokeInvitation } from '../src/lib/server/invitations.ts';

test('Drive admission is invite-only and atomic through the final available seat', async (t) => {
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

  const account = (index: number) => index.toString(16).padStart(64, '0');
  const issue = async () => {
    const invite = await issueInvitation(db, 3600);
    assert.ok(invite);
    return { ...invite, proof: await invitationProof(invite.code) };
  };
  const denied = (result: unknown, reason: string) => assert.deepEqual(result, { ok: false, problem: reason });
  const accepted = { ok: true, value: null };
  const legacy = account(0);
  await db.prepare('INSERT INTO drive_beta_members VALUES (?)').bind(legacy).run();
  await db.prepare('INSERT INTO drive_preview_enrollment VALUES (?)').bind(legacy).run();
  assert.equal(await hasDriveSeat(db, legacy), false);
  assert.equal(await hasActiveDriveSeat(db, legacy), false);
  denied(await claimDriveSeat(db, legacy, false), 'inviteRequired');
  denied(await claimDriveSeat(db, account(1), false, 'a'.repeat(64)), 'inviteInvalid');

  const expired = await issue();
  await db.prepare('UPDATE drive_invitations SET expires_at = unixepoch() WHERE id = ?').bind(expired.id).run();
  denied(await claimDriveSeat(db, account(1), false, expired.proof), 'inviteExpired');
  const arbitrated = await issue();
  const [claim, revocation] = await Promise.all([
    claimDriveSeat(db, account(99), false, arbitrated.proof), revokeInvitation(db, arbitrated.id)
  ]);
  assert.notEqual(claim.ok, revocation.ok);
  if (claim.ok) {
    denied(revocation, 'inviteUsed');
    await db.prepare('UPDATE drive_invitations SET account_id = NULL WHERE id = ?').bind(arbitrated.id).run();
  } else {
    denied(claim, 'inviteRevoked');
  }

  const revoked = await issue();
  assert.deepEqual(await revokeInvitation(db, revoked.id), accepted);
  assert.deepEqual(await revokeInvitation(db, revoked.id), accepted);
  denied(await claimDriveSeat(db, account(1), false, revoked.proof), 'inviteRevoked');

  const shared = await issue();
  denied(await claimDriveSeat(db, account(1), true, shared.proof), 'enrollmentPaused');
  const sharedRace = await Promise.all([1, 2].map(n => claimDriveSeat(db, account(n), false, shared.proof)));
  assert.equal(sharedRace.filter(r => r.ok).length, 1);
  assert.equal(sharedRace.filter(r => !r.ok && r.problem === 'inviteUsed').length, 1);
  const winner = account(sharedRace[0].ok ? 1 : 2);
  assert.deepEqual(await claimDriveSeat(db, winner, true), accepted);
  denied(await revokeInvitation(db, shared.id), 'inviteUsed');
  const abuse = new Abuse(db);
  const staff = () => ({ actor: 'fixture-staff', requestId: crypto.randomUUID() });
  assert.equal(await hasActiveDriveSeat(db, winner), true);
  await abuse.moderate('account', winner, winner, true, staff());
  assert.equal(await hasDriveSeat(db, winner), true);
  assert.equal(await hasActiveDriveSeat(db, winner), false);
  await abuse.moderate('account', winner, winner, false, staff());
  assert.equal(await hasActiveDriveSeat(db, winner), true);

  const simultaneous = await Promise.all([issue(), issue()]);
  assert.deepEqual(await Promise.all(simultaneous.map(i => claimDriveSeat(db, account(3), false, i.proof))),
    [accepted, accepted]);
  assert.equal(await db.prepare('SELECT count(*) AS seats FROM drive_invitations WHERE account_id IS NOT NULL')
    .first('seats'), 2);
  for (let n = 4; n <= 20; n++) {
    assert.deepEqual(await claimDriveSeat(db, account(n), false, (await issue()).proof), accepted);
  }
  const last = await Promise.all([issue(), issue()]);
  const lastSeat = await Promise.all(last.map((i, index) => claimDriveSeat(db, account(21 + index), false, i.proof)));
  assert.equal(lastSeat.filter(r => r.ok).length, 1);
  assert.equal(lastSeat.filter(r => !r.ok && r.problem === 'cohortFull').length, 1);
  assert.equal(await db.prepare('SELECT count(*) AS seats FROM drive_invitations WHERE account_id IS NOT NULL')
    .first('seats'), 20);

  const waiting = lastSeat[0].ok ? 1 : 0;
  await db.prepare('UPDATE drive_invitations SET account_id = NULL WHERE account_id = ?').bind(winner).run();
  denied(await claimDriveSeat(db, winner, false), 'inviteRequired');
  denied(await claimDriveSeat(db, winner, false, shared.proof), 'inviteUsed');
  assert.deepEqual(await claimDriveSeat(db, account(21 + waiting), false, last[waiting].proof), accepted);
});
