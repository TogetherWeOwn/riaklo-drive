import { redirect } from '@sveltejs/kit';
import { problem } from '#lib/drive.ts';
import { admitCoreMember, isPreview, sessionCookie } from '#lib/server/core.ts';
import { checkSignInRate, CORE_SESSION_SECONDS, coreSessionStore, finishCoreSignIn } from '#lib/server/core-oidc.ts';
import { unwrap } from '#lib/server/http.ts';
import { Signals } from '#lib/server/signals.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async (event) => {
  if (isPreview(event)) return unwrap(problem('missing'), event);
  await checkSignInRate(event, 'signin-callback');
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
  new Signals(event.locals.env.DRIVE_SIGNALS).signIn('session');
  redirect(303, '/');
};
