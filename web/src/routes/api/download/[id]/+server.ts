import { redirect } from '@sveltejs/kit';
import { problem } from '#lib/drive.ts';
import { activeSession, previewWorkspace } from '#lib/server/core.ts';
import { attachment, storageAttachment, unwrap } from '#lib/server/http.ts';
import { downloadEtag, downloadRange, matchesDownloadEtag } from '#lib/server/download.ts';
import { Storage } from '#lib/server/storage.ts';
import { validId } from '#lib/server/entry-input.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async (event) => {
  const start = Date.now();
  const session = await activeSession(event);
  if (!session) return unwrap(problem('unauthorized'), event);
  const { id } = event.params;
  if (!validId(id)) unwrap(problem('missing'), event);
  const grant = event.url.searchParams.get('grant');
  if (session.mode === 'library') {
    const storage = event.locals.env.DRIVE_STORAGE;
    if (!session.uploads || !storage) return unwrap(problem('unavailable'), event);
    if (grant !== null) return unwrap(problem('missing'), event);
    const row = await session.files.downloadable(id, Date.now());
    if (!row) return unwrap(problem('missing'), event);

    const etag = await downloadEtag(row.objectKey, row.name);
    const headers = new Headers({
      'accept-ranges': 'bytes',
      'cache-control': 'private, no-cache, no-transform',
      etag,
      vary: 'Cookie'
    });
    const request = event.request;
    if (matchesDownloadEtag(request.headers.get('if-none-match'), etag)) {
      return new Response(null, { status: 304, headers });
    }
    if (request.method === 'HEAD') {
      const file = attachment(row.name, null, row.size);
      headers.forEach((value, key) => file.headers.set(key, value));
      return file;
    }

    const ifRange = request.headers.get('if-range');
    const range = ifRange === null || ifRange === etag
      ? downloadRange(request.headers.get('range'), row.size) : undefined;
    if (range === null) {
      return Response.json({ message: 'The requested byte range is unavailable.', requestId: event.locals.requestId }, {
        status: 416, headers: { 'content-range': `bytes */${row.size}`, 'accept-ranges': 'bytes' }
      });
    }
    const file = storageAttachment(await new Storage(storage).download(row, range),
      event, start, 'file');
    file.headers.forEach((value, key) => headers.set(key, value));
    if (range) headers.set('content-range', `bytes ${range.start}-${range.end}/${row.size}`);
    return new Response(file.body, { status: range ? 206 : 200, headers });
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
