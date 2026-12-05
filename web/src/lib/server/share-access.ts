import type { RequestEvent } from '@sveltejs/kit';
import { problem } from '#lib/drive.ts';
import { shareKeyHash, shareKeyPattern } from './abuse';
import { abuseFor } from './core';
import { validId } from './entry-input';
import { unwrap } from './http';

export const shareCookie = 'drive_share';

export async function findShare(event: RequestEvent<{ id: string }>, key: string | undefined) {
  const abuse = abuseFor(event);
  const { id } = event.params;
  if (!abuse || !validId(id) || !key || !shareKeyPattern.test(key)) return;
  const hash = await shareKeyHash(key);
  const file = await abuse.file(id, hash);
  if (!file) return;
  return { abuse, file, hash, id };
}

export async function shareAccess(event: RequestEvent<{ id: string }>) {
  return await findShare(event, event.cookies.get(shareCookie)) ?? unwrap(problem('missing'), event);
}
