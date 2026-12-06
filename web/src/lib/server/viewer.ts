import { redirect, type RequestEvent } from '@sveltejs/kit';
import { problem } from '#lib/drive.ts';
import { readableText, viewable, viewSource, VIEW_TEXT_LIMIT } from '#lib/view.ts';
import { validId } from './entry-input.ts';
import { unwrap } from './http.ts';
import type { LibrarySession } from './library-file.ts';
import { Storage } from './storage.ts';

/** Everything the viewer page renders for one file the signed-in member owns. */
export async function loadViewer(event: RequestEvent, session: LibrarySession, id: string) {
  if (!validId(id)) return unwrap(problem('missing'), event);
  const storage = event.locals.env.DRIVE_STORAGE;
  if (!session.uploads || !storage) return unwrap(problem('unavailable'), event);
  // Scoped to the signed-in account: another member's file looks like a missing one.
  const row = await session.files.downloadable(id, Date.now());
  if (!row) return unwrap(problem('missing'), event);
  const view = viewable(row.name);
  // HTML, SVG and every type outside the allow-list stay downloads.
  if (!view) redirect(303, `/api/download/${id}`);
  // The response hook widens the page policy for a PDF only.
  event.locals.viewKind = view.kind;

  let text: string | null = null;
  const truncated = view.kind === 'text' && row.size > VIEW_TEXT_LIMIT;
  if (view.kind === 'text') {
    const range = truncated ? { start: 0, end: VIEW_TEXT_LIMIT - 1 } : undefined;
    const file = unwrap(await new Storage(storage).download(row, range), event);
    text = readableText(new Uint8Array(await new Response(file.body).arrayBuffer()), truncated);
  }
  return {
    id,
    name: row.name,
    size: row.size,
    kind: view.kind,
    source: viewSource(id),
    download: `/api/download/${id}`,
    back: row.parent ? `/?folder=${encodeURIComponent(row.parent)}` : '/',
    text,
    truncated: text !== null && truncated,
    textLimit: VIEW_TEXT_LIMIT,
    requestId: event.locals.requestId
  };
}
