import { problem } from '#lib/drive.ts';
import { activeSession } from '#lib/server/core.ts';
import { unwrap } from '#lib/server/http.ts';
import { loadViewer } from '#lib/server/viewer.ts';
import type { PageServerLoad } from './$types';

// The viewer page ships no client script. Images, PDFs and media load from the
// same-origin /api/view route, and text is read on the server so the page needs no fetch.
export const csr = false;

export const load: PageServerLoad = async (event) => {
  const session = await activeSession(event);
  if (!session) return unwrap(problem('unauthorized'), event);
  if (session.mode !== 'library') return unwrap(problem('unavailable'), event);
  return loadViewer(event, session, event.params.id);
};
