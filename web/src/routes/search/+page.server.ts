import { error, redirect } from '@sveltejs/kit';
import { describe } from '#lib/server/http.ts';
import { searchLibrary } from '#lib/server/search-request.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async (event) => {
  const outcome = await searchLibrary(event);
  if (outcome.ok) {
    const { listing, download } = outcome.value;
    return { query: listing?.query ?? '', failure: null, listing: listing ?? null, download };
  }
  const code = outcome.problem;
  if (code === 'accountClosed') redirect(303, '/data');
  const { status, message, requestId } = describe(code, event.locals.requestId);
  // A bad query or cursor stays on the page with the form so the member can correct it.
  if (code === 'searchInvalid' || code === 'invalid') {
    return {
      query: (event.url.searchParams.get('q') ?? '').slice(0, 200),
      failure: { message, requestId }, listing: null, download: false
    };
  }
  if (code === 'unavailable') {
    error(503, { message: 'Search could not be completed.', requestId, retryFiles: true });
  }
  error(status, { message, requestId });
};
