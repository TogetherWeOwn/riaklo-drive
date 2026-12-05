import { problem } from '#lib/drive.ts';
import { reply } from '#lib/server/http.ts';
import { searchLibrary } from '#lib/server/search-request.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async (event) => {
  const outcome = await searchLibrary(event, event.url.searchParams);
  if (!outcome.ok) return reply(outcome, event);
  return reply(outcome.value.listing ? { ok: true, value: outcome.value.listing } : problem('searchInvalid'), event);
};
