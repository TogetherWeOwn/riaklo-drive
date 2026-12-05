import { ok, problem } from '../drive.ts';
import { isDisabled } from './abuse.ts';
import { hashSecret, randomHexSecret } from './secret.ts';

const cohortCap = 20;
export const maxInviteLifetimeSeconds = 30 * 24 * 60 * 60;

export async function invitationProof(code: string) {
  // The proof in the flow cookie is a bearer credential. D1 stores its hash, which cannot redeem a code.
  return hashSecret(code);
}

export async function issueInvitation(db: D1Database, lifetimeSeconds: number, recipientAccountId?: string) {
  const id = crypto.randomUUID();
  const code = randomHexSecret();
  const expiresAt = Math.floor(Date.now() / 1000) + lifetimeSeconds;
  const codeHash = await hashSecret(await invitationProof(code));
  const { meta } = await db.prepare(`
    INSERT INTO drive_invitations (id, code_hash, expires_at, recipient_account_id)
    SELECT ?1, ?2, ?3, ?4
    WHERE NOT EXISTS (SELECT 1 FROM drive_closures WHERE account_id = ?4)
  `).bind(id, codeHash, expiresAt, recipientAccountId ?? null).run();
  if (meta.changes) return { id, code, expiresAt };
}

export async function revokeInvitation(db: D1Database, id: string) {
  const revoked = await db.prepare(`
    UPDATE drive_invitations SET revoked_at = coalesce(revoked_at, unixepoch())
    WHERE id = ? AND redeemed_at IS NULL
    RETURNING id
  `).bind(id).first();
  if (revoked) return ok(null);
  const used = await db.prepare('SELECT 1 FROM drive_invitations WHERE id = ?').bind(id).first();
  return problem(used ? 'inviteUsed' : 'inviteNotFound');
}

export async function hasDriveSeat(db: D1Database, accountId: string) {
  return !!await db.prepare('SELECT 1 FROM drive_invitations WHERE account_id = ?')
    .bind(accountId).first();
}

export async function hasActiveDriveSeat(db: D1Database, accountId: string) {
  return !!await db.prepare(`
    SELECT 1 FROM drive_invitations WHERE account_id = ?1
      AND NOT EXISTS (SELECT 1 FROM drive_disabled
        WHERE target = 'account' AND account_id = ?1 AND target_id = ?1)
  `).bind(accountId).first();
}

export async function claimDriveSeat(db: D1Database, accountId: string, paused: boolean, proof?: string) {
  if (await isDisabled(db, 'account', accountId)) return problem('unauthorized');
  if (await hasDriveSeat(db, accountId)) return ok(null);
  if (paused) return problem('enrollmentPaused');
  if (!proof) return problem('inviteRequired');
  const hash = await hashSecret(proof);
  // D1 serializes writes. One update checks eligibility and capacity and consumes the invitation.
  const claimed = await db.prepare(`
    UPDATE drive_invitations SET account_id = ?2, redeemed_at = unixepoch()
    WHERE code_hash = ?1 AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > unixepoch()
      AND (recipient_account_id IS NULL OR recipient_account_id = ?2)
      AND NOT EXISTS (SELECT 1 FROM drive_invitations WHERE account_id = ?2)
      AND NOT EXISTS (SELECT 1 FROM drive_closures WHERE account_id = ?2)
      AND NOT EXISTS (SELECT 1 FROM drive_disabled WHERE target = 'account' AND account_id = ?2 AND target_id = ?2)
      AND (SELECT count(*) FROM drive_invitations WHERE account_id IS NOT NULL) < ?3
    RETURNING id
  `).bind(hash, accountId, cohortCap).first();
  if (claimed) return ok(null);

  if (await isDisabled(db, 'account', accountId)) return problem('unauthorized');
  if (await hasDriveSeat(db, accountId)) return ok(null);
  if (await db.prepare('SELECT 1 FROM drive_closures WHERE account_id = ?').bind(accountId).first()) {
    return problem('accountClosed');
  }
  const invite = await db.prepare(`
    SELECT redeemed_at IS NOT NULL AS used, revoked_at IS NOT NULL AS revoked, expires_at <= unixepoch() AS expired
    FROM drive_invitations WHERE code_hash = ?1 AND (recipient_account_id IS NULL OR recipient_account_id = ?2)
  `).bind(hash, accountId).first<{ used: number; revoked: number; expired: number }>();
  if (!invite) return problem('inviteInvalid');
  if (invite.used) return problem('inviteUsed');
  if (invite.revoked) return problem('inviteRevoked');
  if (invite.expired) return problem('inviteExpired');
  return problem('cohortFull');
}
