import type { WorkerEnv } from './core';
import { accountId, coreIssuer, coreRequest, deadline, opaque } from './core-oidc';
import { Lifecycle } from './lifecycle';
import type { Signals } from './signals';

type Delivery = {
  id: string;
  account_id: string;
  delete_after: number;
  phase: 'window' | 'purge';
};

export async function receiveCoreClosures(env: WorkerEnv, db: D1Database, signals: Signals) {
  const issuer = coreIssuer(env);
  if (!issuer) return;
  const key = env.DRIVE_CORE_CLOSURE_KEY;
  if (!opaque(key)) throw new Error('Account closure consumer key unavailable');
  const headers = { authorization: 'Bearer ' + key };
  const path = '/api/v1/account-closures';
  const response = await coreRequest(issuer, path, { headers });
  if (response.status !== 200) throw new Error('Account closure service unavailable');
  const { closures } = await response.json<{ closures: Delivery[] }>();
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
    'DELETE FROM drive_abuse_reports WHERE share_id IN (SELECT id FROM drive_shares WHERE account_id = ?)',
    'DELETE FROM drive_shares WHERE account_id = ?',
    'DELETE FROM drive_abuse_actions WHERE account_id = ?',
    'DELETE FROM drive_usage WHERE account_id = ?',
    'DELETE FROM drive_beta_members WHERE account_id = ?',
    'DELETE FROM drive_preview_enrollment WHERE account_id = ?'
  ];
  const results = await db.batch(statements.map((sql) => db.prepare(sql).bind(id)));
  for (const { meta } of results) signals.d1(meta);
  return true;
}
