import { redirect } from '@sveltejs/kit';
import { problem } from '$lib/drive';
import { admitCoreMember, isPreview, sessionCookie } from '$lib/server/core';
import { CORE_SESSION_SECONDS, coreSessionStore, finishCoreSignIn } from '$lib/server/core-oidc';
import { unwrap } from '$lib/server/http';
import { Signals } from '$lib/server/signals';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async (event) => {
  event.setHeaders({ 'cache-control': 'private, no-store' });
  if (isPreview(event)) return unwrap(problem('missing'), event);
  const result = await finishCoreSignIn(event).catch(() => problem('unavailable'));
  const { identity, credential } = unwrap(result, event);
  const admitted = await admitCoreMember(event, identity.account_id, identity.delete_after !== null);
  if (!admitted.ok) {
    await coreSessionStore(event, credential)?.close();
    return unwrap(admitted, event);
  }

  const name = sessionCookie(event.url);
  const previous = event.cookies.get(name);
  if (previous) await coreSessionStore(event, previous)?.close();
  event.cookies.set(name, credential, {
    path: '/', httpOnly: true, secure: true, sameSite: 'lax', maxAge: CORE_SESSION_SECONDS
  });
  new Signals(event.platform?.env.DRIVE_SIGNALS).signIn('session');
  redirect(303, '/');
};
