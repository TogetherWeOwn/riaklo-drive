import { problem } from '#lib/drive.ts';
import { activeSession } from '#lib/server/core.ts';
import { unwrap } from '#lib/server/http.ts';
import { serveLibraryFile } from '#lib/server/library-file.ts';
import { validId } from '#lib/server/entry-input.ts';
import type { RequestHandler } from './$types';

// The inline counterpart of /api/download/[id]: the same session, account scope,
// ranges and revalidation. An allow-listed type is shown in the browser and
// every other type, such as HTML or SVG, is still sent as a download.
export const GET: RequestHandler = async (event) => {
  const start = Date.now();
  const session = await activeSession(event);
  if (!session) return unwrap(problem('unauthorized'), event);
  const { id } = event.params;
  if (!validId(id)) unwrap(problem('missing'), event);
  if (session.mode !== 'library') return unwrap(problem('unavailable'), event);
  return serveLibraryFile(event, session, id, start, true);
};
