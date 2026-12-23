import type { WorkerEnv } from './core';
import { accountId, configuredCoreIssuer, coreRequest, deadline, opaque } from './core-oidc.ts';
import { Lifecycle } from './lifecycle.ts';
import type { Signals } from './signals';

type Delivery = {
  id: string;
  account_id: string;
  delete_after: number;
  phase: 'window' | 'purge';
};

export async function receiveCoreClosures(env: WorkerEnv, db: D1Database, signals: Signals) {
  if (env.DRIVE_LIFECYCLE_ENABLED !== 'true') return;
  const issuer = configuredCoreIssuer(env);
  if (!issuer) return;
  const key = env.DRIVE_CORE_CLOSURE_KEY;
  if (!opaque(key)) throw new Error('Account closure consumer key unavailable');
  const headers = { authorization: 'Bearer ' + key };
  const path = '/api/v1/account-closures';
  const response = await coreRequest(issuer, path, { headers });
  if (response.status !== 200) throw new Error('Account closure service unavailable');
  const { closures } = await response.json() as { closures: Delivery[] };
  if (!Array.isArray(closures) || closures.length > 100) throw new Error('Invalid account closure batch');
  for (const event of closures) {
    if (!opaque(event.id) || !accountId(event.account_id) || !deadline(event.delete_after) ||
        (event.phase !== 'window' && event.phase !== 'purge')) throw new Error('Invalid account closure');
    await new Lifecycle(db, event.account_id, signals).recordCoreClosure(event.delete_after * 1000);
  }
  return async () => {
    for (const event of closures) {
      if (event.phase === 'purge' && !await purgeCoreAccountMetadata(db, event.account_id, signals)) continue;
      const acknowledgment = await coreRequest(issuer, path + '/ack', {
        headers, method: 'POST', body: new URLSearchParams({ id: event.id, phase: event.phase })
      });
      if (acknowledgment.status !== 204) throw new Error('Account closure acknowledgment failed');
    }
  };
}

async function purgeCoreAccountMetadata(db: D1Database, id: string, signals: Signals) {
  const remaining = await db.prepare('SELECT 1 FROM drive_entries WHERE account_id = ? LIMIT 1').bind(id).first();
  if (remaining) return false;
  // The persisted closure prevents new entries while this account is being removed.
  const statements = [
    // Reports, moderation actions and repeat infringements have their own retention requirements.
    `DELETE FROM drive_shares WHERE account_id = ?
      AND NOT EXISTS (SELECT 1 FROM drive_abuse_reports WHERE share_id = drive_shares.id)
      AND NOT EXISTS (SELECT 1 FROM drive_abuse_actions
        WHERE target = 'share' AND account_id = drive_shares.account_id AND target_id = drive_shares.id)`,
    'DELETE FROM drive_active_restrictions WHERE account_id = ?',
    'DELETE FROM drive_usage WHERE account_id = ?',
    'DELETE FROM drive_beta_members WHERE account_id = ?',
    'DELETE FROM drive_invitations WHERE account_id = ?1 OR recipient_account_id = ?1',
    'DELETE FROM drive_preview_enrollment WHERE account_id = ?'
  ];
  const results = await db.batch(statements.map((sql) => db.prepare(sql).bind(id)));
  for (const { meta } of results) signals.d1(meta);
  return true;
}
