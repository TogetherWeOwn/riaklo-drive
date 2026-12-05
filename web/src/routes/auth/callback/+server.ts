import { redirect } from '@sveltejs/kit';
import { problem } from '$lib/drive';
import { admitCoreMember, isPreview, sessionCookie } from '$lib/server/core';
import { CORE_SESSION_SECONDS, coreSessionStore, finishCoreSignIn } from '$lib/server/core-oidc';
import { unwrap } from '$lib/server/http';
import { Signals } from '$lib/server/signals';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async (event) => {
  if (isPreview(event)) return unwrap(problem('missing'), event);
  const result = await finishCoreSignIn(event, (identity, proof) =>
    admitCoreMember(event, identity.account_id, identity.delete_after !== null, proof))
    .catch(() => problem('unavailable'));
  const credential = unwrap(result, event);

  const name = sessionCookie(event.url);
  const previous = event.cookies.get(name);
  if (previous) await coreSessionStore(event, previous)?.close();
  event.cookies.set(name, credential, {
    path: '/', httpOnly: true, secure: true, sameSite: 'lax', maxAge: CORE_SESSION_SECONDS
  });
  new Signals(event.platform?.env.DRIVE_SIGNALS).signIn('session');
  redirect(303, '/');
};
