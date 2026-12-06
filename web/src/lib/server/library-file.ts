import { problem } from '#lib/drive.ts';
import { inlineHeaders, viewable } from '#lib/view.ts';
import type { RequestEvent } from '@sveltejs/kit';
import type { activeSession } from './core.ts';
import { downloadEtag, downloadRange, matchesDownloadEtag } from './download.ts';
import { attachment, storageAttachment, unwrap } from './http.ts';
import { Storage } from './storage.ts';

type Session = NonNullable<Awaited<ReturnType<typeof activeSession>>>;
export type LibrarySession = Extract<Session, { mode: 'library' }>;

/**
 * Stream one stored file to its owner. The same authorized path serves both the
 * attachment download and the in-browser view: `view` only ever changes the
 * response to inline for an allow-listed type, and every other type, such as
 * HTML or SVG, still downloads.
 */
export async function serveLibraryFile(
  event: RequestEvent, session: LibrarySession, id: string, start: number, view: boolean
) {
  const storage = event.locals.env.DRIVE_STORAGE;
  if (!session.uploads || !storage) return unwrap(problem('unavailable'), event);
  // The lookup is scoped to the signed-in account, so another member's file is "missing".
  const row = await session.files.downloadable(id, Date.now());
  if (!row) return unwrap(problem('missing'), event);
  const inline = view ? viewable(row.name) : null;

  const etag = await downloadEtag(row.objectKey, row.name, inline?.type);
  const headers = new Headers({
    'accept-ranges': 'bytes',
    'cache-control': 'private, no-cache, no-transform',
    etag,
    vary: 'Cookie'
  });
  const request = event.request;
  if (matchesDownloadEtag(request.headers.get('if-none-match'), etag)) {
    // A browser merges a 304's headers into its stored copy, so an inline file repeats its
    // sealed policy here instead of leaving the stored response with the download lock.
    if (inline) for (const [key, value] of Object.entries(inlineHeaders(row.name, inline))) headers.set(key, value);
    return new Response(null, { status: 304, headers });
  }
  if (request.method === 'HEAD') {
    const file = attachment(row.name, null, row.size, inline);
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
    event, start, 'file', inline);
  file.headers.forEach((value, key) => headers.set(key, value));
  if (range) headers.set('content-range', `bytes ${range.start}-${range.end}/${row.size}`);
  return new Response(file.body, { status: range ? 206 : 200, headers });
}
