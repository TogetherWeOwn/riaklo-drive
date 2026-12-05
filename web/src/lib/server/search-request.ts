import { isHttpError, type RequestEvent } from '@sveltejs/kit';
import { ok, problem, type Result, type SearchListing } from '#lib/drive.ts';
import { activeSession } from './core.ts';
import { parseLibraryPage, type LibraryPage } from './library.ts';
import { searchEnabled } from './release-controls.ts';
import { parseSearchQuery } from './search.ts';
import { Signals } from './signals.ts';

type Session = NonNullable<Awaited<ReturnType<typeof activeSession>>>;
type LibrarySession = Extract<Session, { mode: 'library' }>;

// `listing` is absent until the member has entered a query.
export type SearchOutcome = { listing?: SearchListing; download: boolean };

// Shared by the search page and its JSON API so both enforce the same scope and flag.
// `params` carries q, after and before: the API reads them from the URL, the page from its form body.
export async function searchLibrary(event: RequestEvent, params: URLSearchParams): Promise<Result<SearchOutcome>> {
  const start = Date.now();
  if (!searchEnabled(event)) return problem('missing');
  let session: Session | null;
  try {
    session = await activeSession(event);
  } catch (failure) {
    if (isHttpError(failure)) throw failure;
    return problem('unavailable');
  }
  if (!session) return problem('unauthorized');
  if (session.mode !== 'library') return problem('missing');
  const query = parseSearchQuery(params);
  if (!query.ok) return query;
  const page = parseLibraryPage(params);
  if (!page.ok) return page;
  if (query.value === undefined) return ok({ download: !!session.uploads });
  return run(event, session, query.value, page.value, start);
}

async function run(
  event: RequestEvent, session: LibrarySession, query: string, page: LibraryPage | undefined, start: number
): Promise<Result<SearchOutcome>> {
  const signals = new Signals(event.locals.env.DRIVE_SIGNALS);
  try {
    // Read the closure alongside the search, as the file listing does.
    // A closed workspace wins over a failed search, so settle both before deciding.
    const [closure, found] = await Promise.allSettled([session.lifecycle?.state(), session.files.search(query, page)]);
    if (closure.status === 'fulfilled' && closure.value && closure.value.deleteAfter <= Date.now()) return problem('accountClosed');
    if (closure.status === 'rejected') throw closure.reason;
    if (found.status === 'rejected') throw found.reason;
    signals.search(found.value.ok ? 'ok' : 'error', Date.now() - start);
    return found.value.ok ? ok({ listing: found.value.value, download: !!session.uploads }) : found.value;
  } catch {
    signals.search('error', Date.now() - start);
    return problem('unavailable');
  }
}
