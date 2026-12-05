import { error, fail, redirect, type RequestEvent } from '@sveltejs/kit';
import { describe, readForm } from '#lib/server/http.ts';
import { searchLibrary } from '#lib/server/search-request.ts';
import type { Actions, PageServerLoad } from './$types';

// The query travels in a POST body, never the URL, so the Web Analytics beacon on this
// HTML page reports only /search and a file-name fragment is not sent to a third party.
async function run(event: RequestEvent, params: URLSearchParams) {
  const outcome = await searchLibrary(event, params);
  if (outcome.ok) return { value: outcome.value, failed: undefined };
  const code = outcome.problem;
  if (code === 'accountClosed') redirect(303, '/data');
  const { status, message, requestId } = describe(code, event.locals.requestId);
  // A bad query or cursor stays on the page with the form so the member can correct it.
  if (code === 'searchInvalid' || code === 'invalid') {
    return { value: undefined, failed: fail(status, { query: (params.get('q') ?? '').slice(0, 200), failure: { message, requestId } }) };
  }
  if (code === 'unavailable') {
    error(503, { message: 'Search could not be completed.', requestId, retryFiles: true });
  }
  error(status, { message, requestId });
}

// Opening the page checks the flag and the session, and shows the empty form.
export const load: PageServerLoad = async (event) => {
  await run(event, new URLSearchParams());
  return {};
};

export const actions: Actions = {
  default: async (event) => {
    const form = await readForm(event.request);
    const params = new URLSearchParams();
    for (const key of ['q', 'after', 'before']) {
      const value = form?.get(key);
      if (typeof value === 'string') params.set(key, value);
    }
    const result = await run(event, params);
    if (!result.value) return result.failed;
    const { listing, download } = result.value;
    return { query: listing?.query ?? '', listing: listing ?? null, download };
  }
};
