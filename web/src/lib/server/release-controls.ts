import type { RequestEvent } from '@sveltejs/kit';

export function enrollmentPaused(event: RequestEvent) {
  return event.platform?.env.DRIVE_ENROLLMENT_PAUSED === 'true';
}

export function driveReadOnly(event: RequestEvent) {
  return event.platform?.env.DRIVE_READ_ONLY === 'true';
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
