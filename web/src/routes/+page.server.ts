import { fail, redirect, type RequestEvent } from '@sveltejs/kit';
import { problem, type Problem } from '$lib/drive';
import { activeSession, coreClient, isPreview, sessionCookie } from '$lib/server/core';
import { boundedBody, describe, unwrap } from '$lib/server/http';
import { PREVIEW_SESSION_SECONDS, validId } from '$lib/server/preview-files';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async (event) => {
  const preview = isPreview(event);
  const session = await activeSession(event);
  const folder = event.url.searchParams.get('folder');
  if (!session) return { preview, workspace: null };
  if (folder && !validId(folder)) unwrap(problem('missing'), event);
  return { preview, workspace: { member: session.member, listing: unwrap(await session.files.list(folder), event) } };
};

function actionError(event: RequestEvent, code: Problem, action: string) {
  const { status, message, requestId } = describe(code, event.locals.requestId);
  return fail(status, { message, requestId, action });
}

async function readForm(request: Request) {
  const body = await boundedBody(request, 4096);
  if (!body) return;
  const contentType = request.headers.get('content-type');
  if (!contentType) return;
  try {
    return await new Response(body, { headers: { 'content-type': contentType } }).formData();
  } catch {
    return;
  }
}

async function edit(event: RequestEvent, action: 'folder' | 'rename' | 'delete' | 'discard') {
  const session = await activeSession(event);
  if (!session) return actionError(event, 'unauthorized', action);
  const form = await readForm(event.request);
  if (!form) return actionError(event, 'invalid', action);
  const name = form.get('name');
  const id = form.get('id');
  const folder = form.get('folder');
  if (action === 'folder') {
    if (typeof name !== 'string' || (folder !== '' && (typeof folder !== 'string' || !validId(folder)))) {
      return actionError(event, 'invalid', action);
    }
    const result = await session.files.createFolder(folder || null, name);
    return result.ok ? { action, message: 'Folder created.' } : actionError(event, result.problem, action);
  }
  if (typeof id !== 'string' || !validId(id)) return actionError(event, 'invalid', action);
  if (action === 'discard') {
    const result = await session.files.abortUpload(id);
    return result.ok ? { action, message: 'Upload discarded.' } : actionError(event, result.problem, action);
  }
  if (action === 'delete') {
    const result = await session.files.remove(id);
    return result.ok ? { action, message: 'Item deleted.' } : actionError(event, result.problem, action);
  }
  if (typeof name !== 'string') return actionError(event, 'invalid', action);
  const result = await session.files.rename(id, name);
  return result.ok ? { action, message: 'Item renamed.' } : actionError(event, result.problem, action);
}

export const actions: Actions = {
  signIn: async (event) => {
    const form = await readForm(event.request);
    if (!form) return actionError(event, 'invalid', 'signIn');
    const key = form.get('previewKey');
    const core = coreClient(event);
    const credential = event.cookies.get(sessionCookie(event.url));
    if (credential && await core.session(credential)) redirect(303, '/');
    const result = await core.signIn({ returnTo: event.url.origin, previewKey: typeof key === 'string' ? key : undefined });
    if (!result.ok) return actionError(event, result.problem, 'signIn');
    if (result.value.kind === 'redirect') redirect(303, result.value.url);
    event.cookies.set(sessionCookie(event.url), result.value.credential, {
      path: '/', httpOnly: true, secure: event.url.protocol === 'https:', sameSite: 'lax', maxAge: PREVIEW_SESSION_SECONDS
    });
    redirect(303, '/');
  },
  signOut: async (event) => {
    const credential = event.cookies.get(sessionCookie(event.url));
    if (credential) await coreClient(event).signOut(credential);
    event.cookies.delete(sessionCookie(event.url), { path: '/' });
    redirect(303, '/');
  },
  folder: (event) => edit(event, 'folder'),
  rename: (event) => edit(event, 'rename'),
  delete: (event) => edit(event, 'delete'),
  discard: (event) => edit(event, 'discard')
};
