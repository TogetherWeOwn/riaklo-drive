import type { DriveEntitlement } from './paid-pilot';
import type { RequestEvent } from '@sveltejs/kit';

export function enrollmentPaused(event: RequestEvent) {
  return event.platform?.env.DRIVE_ENROLLMENT_PAUSED === 'true';
}

export function driveReadOnly(event: RequestEvent, paid?: Pick<DriveEntitlement, 'plan'> | null) {
  return event.platform?.env.DRIVE_READ_ONLY === 'true' || paid?.plan === null;
}

// Called after the preview adapter authenticates a stable account ID.
// The live adapter must enforce the same pause at its durable admission step.
export async function admitPreviewMember(db: D1Database, accountId: string, paused: boolean) {
  if (paused) {
    return !!await db.prepare('SELECT 1 FROM drive_preview_enrollment WHERE account_id = ?')
      .bind(accountId).first();
  }
  await db.prepare('INSERT INTO drive_preview_enrollment (account_id) VALUES (?) ON CONFLICT DO NOTHING')
    .bind(accountId).run();
  return true;
}
