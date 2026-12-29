import type { RequestEvent } from '@sveltejs/kit';
import { problem } from '#lib/drive.ts';
import { shareKeyHash, shareKeyPattern } from './abuse';
import { abuseFor } from './core';
import { validId } from './entry-input';
import { unwrap } from './http';

export const shareCookie = 'drive_share';

/** The presented link, live or not. It grants nothing by itself. */
export async function presentedShare(event: RequestEvent<{ id: string }>, key: string | undefined) {
  const abuse = abuseFor(event);
  const { id } = event.params;
  if (!abuse || !validId(id) || !key || !shareKeyPattern.test(key)) return;
  return { abuse, id, hash: await shareKeyHash(key) };
}

export async function findShare(event: RequestEvent<{ id: string }>, key: string | undefined) {
  const share = await presentedShare(event, key);
  const file = share && await share.abuse.file(share.id, share.hash);
  if (!file) return;
  return { ...share, file };
}

export async function shareAccess(event: RequestEvent<{ id: string }>) {
  return await findShare(event, event.cookies.get(shareCookie)) ?? unwrap(problem('missing'), event);
}
