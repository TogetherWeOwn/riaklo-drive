import { redirect, type RequestEvent } from '@sveltejs/kit';
import { problem } from '#lib/drive.ts';
import { shareKeyHash, shareKeyPattern } from './abuse';
import { shareConfig } from './core';
import { validId } from './entry-input';
import { unwrap } from './http';
import { findShare, shareCookie } from './share-access';
import { Shares } from './shares';

const REPORT_GRACE_SECONDS = 60 * 60;

export function shareStore(event: RequestEvent) {
  const config = shareConfig(event);
  if (!config) return unwrap(problem('shareMissing'), event);
  return { shares: new Shares(config.db), ...config };
}

export async function findBetaShare(event: RequestEvent<{ id: string }>, key = event.cookies.get(shareCookie)) {
  const config = shareConfig(event);
  const { id } = event.params;
  if (!config || !validId(id) || !key || !shareKeyPattern.test(key)) return;
  const secretHash = await shareKeyHash(key);
  return { ...config, shares: new Shares(config.db), link: { id, secretHash } };
}

export async function shareAccess(event: RequestEvent<{ id: string }>) {
  return await findBetaShare(event) ?? unwrap(problem('shareMissing'), event);
}

async function linkExpiry(event: RequestEvent<{ id: string }>, key: string) {
  const beta = await findBetaShare(event, key);
  return (beta && await beta.shares.expiry(beta.link)) ?? (await findShare(event, key))?.file.expiresAt ?? 0;
}

export async function openShare(event: RequestEvent<{ id: string }>) {
  const key = event.url.searchParams.get('key');
  if (key === null) return;
  const { id } = event.params;
  if (!validId(id)) return unwrap(problem('shareMissing'), event);
  const path = `/share/${id}`;
  // Exchange either share format's bearer before rendering HTML or starting Web Analytics.
  const expiresAt = await linkExpiry(event, key).catch(() => {
    console.error({ event: 'drive_share_open_failed', requestId: event.locals.requestId });
    return null;
  });
  const now = Date.now();
  // Keep the issued key and its lifetime if the lookup could not validate the incoming key.
  if (expiresAt === null && event.cookies.get(shareCookie) !== undefined) redirect(303, path);
  // A first visit can still retry after a failed lookup. Every request checks its key.
  if (expiresAt === null || expiresAt > now) {
    event.cookies.set(shareCookie, key, {
      path, httpOnly: true, secure: event.url.protocol === 'https:', sameSite: 'lax',
      // The reporting key can outlive the link. File and download requests still check expiry.
      maxAge: REPORT_GRACE_SECONDS + (expiresAt === null ? 0 : Math.ceil((expiresAt - now) / 1000))
    });
  }
  redirect(303, path);
}
