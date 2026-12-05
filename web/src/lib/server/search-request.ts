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
export async function searchLibrary(event: RequestEvent): Promise<Result<SearchOutcome>> {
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
  const query = parseSearchQuery(event.url.searchParams);
  if (!query.ok) return query;
  const page = parseLibraryPage(event.url.searchParams);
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
    const [closure, found] = await Promise.all([session.lifecycle?.state(), session.files.search(query, page)]);
    if (closure && closure.deleteAfter <= Date.now()) return problem('accountClosed');
    signals.search(found.ok ? 'ok' : 'error', Date.now() - start);
    return found.ok ? ok({ listing: found.value, download: !!session.uploads }) : found;
  } catch {
    signals.search('error', Date.now() - start);
    return problem('unavailable');
  }
}
