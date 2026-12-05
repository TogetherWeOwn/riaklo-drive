import type { DriveEntitlement } from './paid-pilot';
import type { RequestEvent } from '@sveltejs/kit';

export function enrollmentPaused(event: RequestEvent) {
  return event.locals.env.DRIVE_ENROLLMENT_PAUSED === 'true';
}

export function driveReadOnly(event: RequestEvent, paid?: Pick<DriveEntitlement, 'plan'> | null) {
  return event.locals.env.DRIVE_READ_ONLY === 'true' || paid?.plan === null;
}

// Name search is read-only and member-scoped, and stays off until an operator enables it.
export function searchEnabled(event: RequestEvent) {
  return event.locals.env.DRIVE_SEARCH_ENABLED === 'true';
}

// Record admission only after authenticating the account ID and applying enrollment limits.
export async function admitMember(db: D1Database, accountId: string, paused: boolean) {
  if (paused) {
    return !!await db.prepare('SELECT 1 FROM drive_preview_enrollment WHERE account_id = ?')
      .bind(accountId).first();
  }
  await db.prepare('INSERT INTO drive_preview_enrollment (account_id) VALUES (?) ON CONFLICT DO NOTHING')
    .bind(accountId).run();
  return true;
}
