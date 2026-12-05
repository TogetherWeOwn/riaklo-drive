import { redirect, type RequestEvent } from '@sveltejs/kit';
import { problem } from '#lib/drive.ts';
import { shareKeyHash, shareKeyPattern } from './abuse';
import { shareConfig } from './core';
import { validId } from './entry-input';
import { unwrap } from './http';
import { findShare, shareCookie } from './share-access';
import { Shares } from './shares';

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

export async function openShare(event: RequestEvent<{ id: string }>) {
  const key = event.url.searchParams.get('key');
  if (key === null) return;
  const { id } = event.params;
  if (!validId(id)) return unwrap(problem('shareMissing'), event);
  const path = `/share/${id}`;
  const now = Date.now();
  // Exchange either share format's bearer before rendering HTML or starting Web Analytics.
  const beta = await findBetaShare(event, key);
  const expiresAt = (beta && await beta.shares.expiry(beta.link)) ?? (await findShare(event, key))?.file.expiresAt;
  if (expiresAt && expiresAt > now) {
    event.cookies.set(shareCookie, key, {
      path, httpOnly: true, secure: event.url.protocol === 'https:', sameSite: 'lax',
      maxAge: Math.ceil((expiresAt - now) / 1000)
    });
  } else {
    event.cookies.delete(shareCookie, { path });
  }
  redirect(303, path);
}
