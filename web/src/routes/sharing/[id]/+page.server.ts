import { fail, redirect, type RequestEvent } from '@sveltejs/kit';
import { problem } from '$lib/drive';
import { abuseFor, activeSession } from '$lib/server/core';
import { validId } from '$lib/server/entry-input';
import { readForm, unwrap } from '$lib/server/http';
import { driveReadOnly } from '$lib/server/release-controls';
import type { Actions, PageServerLoad } from './$types';

async function owner(event: RequestEvent<{ id: string }>) {
  const abuse = abuseFor(event);
  if (!abuse || !validId(event.params.id)) return unwrap(problem('missing'), event);
  const session = await activeSession(event);
  if (session?.mode !== 'library') return unwrap(problem('unauthorized'), event);
  const account = session.member.accountId;
  const { id } = event.params;
  const file = await abuse.shareFile(account, id);
  if (!file) return unwrap(problem('missing'), event);
  return { abuse, account, id, file };
}

export const load: PageServerLoad = async (event) => ({ ...(await owner(event)).file, readOnly: driveReadOnly(event) });

export const actions: Actions = {
  create: async (event) => {
    const { abuse, account, id } = await owner(event);
    if (driveReadOnly(event)) return unwrap(problem('readOnly'), event);
    const link = await abuse.create(account, id);
    if (!link) return fail(409, { message: 'A new link could not be created for this file.', requestId: event.locals.requestId });
    return { link: new URL(`/share/${link.id}?key=${link.key}`, event.url.origin).href };
  },
  revoke: async (event) => {
    const { abuse, account, id } = await owner(event);
    const shareId = (await readForm(event.request))?.get('shareId');
    if (typeof shareId !== 'string' || !validId(shareId)) return unwrap(problem('invalid'), event);
    await abuse.revoke(account, id, shareId);
    redirect(303, `/sharing/${id}`);
  }
};
