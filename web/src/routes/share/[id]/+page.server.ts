import { fail, redirect } from '@sveltejs/kit';
import { problem } from '$lib/drive';
import { reportReasons } from '$lib/server/abuse';
import { readForm, unwrap } from '$lib/server/http';
import { findShare, shareAccess, shareCookie } from '$lib/server/share-access';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async (event) => {
  const key = event.url.searchParams.get('key');
  if (key !== null) {
    const share = await findShare(event, key);
    if (share) event.cookies.set(shareCookie, key, {
      path: event.url.pathname, httpOnly: true, secure: event.url.protocol === 'https:', sameSite: 'lax',
      expires: new Date(share.file.expiresAt)
    });
    redirect(303, event.url.pathname);
  }
  const { file } = await shareAccess(event);
  return { name: file.name, size: file.size };
};

export const actions: Actions = {
  report: async (event) => {
    const { abuse, id, hash } = await shareAccess(event);
    const value = (await readForm(event.request))?.get('reason');
    const reason = reportReasons.find((reason) => reason === value);
    const { requestId } = event.locals;
    if (!reason) return fail(400, { message: 'Choose a reason for the report.', requestId });
    if (!await abuse.report(id, hash, requestId, reason)) {
      if (!await abuse.file(id, hash)) return unwrap(problem('missing'), event);
      return fail(429, { message: 'Too many reports for this link. Try again in a minute.', requestId });
    }
    return { reported: true, requestId };
  }
};
