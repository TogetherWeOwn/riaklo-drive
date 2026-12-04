import { isDisabled } from '$lib/server/abuse';
import { redirect } from '@sveltejs/kit';
import { problem } from '$lib/drive';
import { activeSession, previewWorkspace } from '$lib/server/core';
import { attachment, storageAttachment, unwrap } from '$lib/server/http';
import { validId } from '$lib/server/entry-input';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async (event) => {
  const start = Date.now();
  const session = await activeSession(event);
  if (!session) return unwrap(problem('unauthorized'), event);
  const { id } = event.params;
  if (!validId(id)) unwrap(problem('missing'), event);
  const grant = event.url.searchParams.get('grant');
  if (session.mode === 'library') {
    if (!session.uploads) return unwrap(problem('unavailable'), event);
    const closure = await session.lifecycle?.state();
    if (closure && closure.deleteAfter <= Date.now()) return unwrap(problem('missing'), event);
    const db = event.platform?.env.DRIVE_LIBRARY;
    if (!db || await isDisabled(db, 'file', session.member.accountId, id)) return unwrap(problem('missing'), event);
    if (grant !== null) return unwrap(problem('missing'), event);
    return storageAttachment(await session.uploads.download(id), event, start, 'file');
  }
  if (grant === null) {
    const download = unwrap(await session.files.presignDownload(id), event);
    redirect(303, download.url);
  }
  const workspace = previewWorkspace(event);
  if (!workspace || !grant || !validId(grant)) {
    return unwrap(problem('expired'), event);
  }
  const file = unwrap(await workspace.redeemDownload(id, grant), event);
  return attachment(file.name, new Blob(file.parts));
};
