import { fail, redirect } from '@sveltejs/kit';
import { problem, type Problem } from '#lib/drive.ts';
import { activeSession, isPreview } from '#lib/server/core.ts';
import { coreCloseUrl } from '#lib/server/core-oidc.ts';
import { validId } from '#lib/server/entry-input.ts';
import { boundedBody, describe, unwrap } from '#lib/server/http.ts';
import { RETENTION_MS, trashCutoff } from '#lib/server/lifecycle.ts';
import { driveReadOnly } from '#lib/server/release-controls.ts';
import type { Actions, PageServerLoad, RequestEvent } from './$types';

async function workspace(event: RequestEvent) {
  const session = await activeSession(event);
  if (!session) return unwrap(problem('unauthorized'), event);
  if (session.mode !== 'library' || !session.lifecycle) return unwrap(problem('unavailable'), event);
  return { lifecycle: session.lifecycle, readOnly: driveReadOnly(event, session.paid), canExport: session.paid?.canExport ?? true };
}

export const load: PageServerLoad = async (event) => {
  const { lifecycle, readOnly, canExport } = await workspace(event);
  const after = event.url.searchParams.get('after') ?? '';
  if (after && !validId(after)) return unwrap(problem('invalid'), event);
  const closure = await lifecycle.state();
  const now = Date.now();
  const expired = !!closure && closure.deleteAfter <= now;
  const trash = expired ? null : await lifecycle.trashed(after, trashCutoff(now, closure?.deleteAfter));
  return {
    closure, expired, readOnly, canExport, coreCloseUrl: isPreview(event) ? null : coreCloseUrl(event) ?? null,
    trash: trash && {
      next: trash.next,
      entries: trash.entries.map((item) => ({
        ...item,
        deleteAfter: closure?.deleteAfter ?? item.trashedAt + RETENTION_MS
      }))
    }
  };
};

function actionError(event: RequestEvent, code: Problem) {
  const { status, ...data } = describe(code, event.locals.requestId);
  return fail(status, data);
}

export const actions: Actions = {
  restore: async (event) => {
    const { lifecycle, readOnly } = await workspace(event);
    if (readOnly) return actionError(event, 'readOnly');
    const body = await boundedBody(event.request, 128);
    const id = body && new URLSearchParams(new TextDecoder().decode(body)).get('id');
    if (!id || !validId(id)) return actionError(event, 'invalid');
    const result = await lifecycle.restore(id);
    return result.ok ? { message: 'Item restored.' } : actionError(event, result.problem);
  },
  close: async (event) => {
    const { lifecycle, readOnly } = await workspace(event);
    if (readOnly) return actionError(event, 'readOnly');
    if (!isPreview(event) && coreCloseUrl(event)) return actionError(event, 'invalid');
    const body = await boundedBody(event.request, 128);
    const confirm = body && new URLSearchParams(new TextDecoder().decode(body)).get('confirm');
    if (confirm !== 'close') return actionError(event, 'invalid');
    await lifecycle.close();
    redirect(303, '/data');
  }
};
