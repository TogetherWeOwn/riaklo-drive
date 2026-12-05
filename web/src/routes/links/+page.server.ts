import { fail, type RequestEvent } from '@sveltejs/kit';
import { problem, type Problem } from '#lib/drive.ts';
import { activeSession } from '#lib/server/core.ts';
import { validId } from '#lib/server/entry-input.ts';
import { describe, readForm, unwrap } from '#lib/server/http.ts';
import { driveReadOnly } from '#lib/server/release-controls.ts';
import { shareStore } from '#lib/server/share-request.ts';
import { expiryHours } from '#lib/server/shares.ts';
import type { Actions, PageServerLoad } from './$types';

async function owner(event: RequestEvent) {
  const { shares } = shareStore(event);
  const session = await activeSession(event);
  if (session?.mode !== 'library') return unwrap(problem('unauthorized'), event);
  return { shares, session, account: session.member.accountId };
}

export const load: PageServerLoad = async (event) => {
  const { shares, session, account } = await owner(event);
  const item = event.url.searchParams.get('item');
  if (item !== null && !validId(item)) return unwrap(problem('missing'), event);
  const selected = item ? unwrap(await session.files.find(item), event) : null;
  return { selected, readOnly: driveReadOnly(event), links: await shares.owned(account, Date.now()) };
};

function actionError(event: RequestEvent, code: Problem) {
  const { status, ...body } = describe(code, event.locals.requestId);
  return fail(status, body);
}

export const actions: Actions = {
  create: async (event) => {
    const { shares, account } = await owner(event);
    if (driveReadOnly(event)) return actionError(event, 'readOnly');
    const form = await readForm(event.request);
    const id = form?.get('id');
    const hours = expiryHours(form?.get('hours') ?? null);
    if (typeof id !== 'string' || !validId(id) || hours === undefined) return actionError(event, 'invalid');
    const created = await shares.create(account, id, hours, Date.now());
    if (!created) return actionError(event, 'shareCreate');
    return { shareUrl: new URL(created.url, event.url.origin).href };
  },
  revoke: async (event) => {
    const { shares, account } = await owner(event);
    const form = await readForm(event.request);
    const id = form?.get('id');
    if (typeof id !== 'string' || !validId(id)) return actionError(event, 'invalid');
    if (!await shares.revoke(account, id, Date.now())) return actionError(event, 'shareMissing');
    return { revoked: true };
  }
};
