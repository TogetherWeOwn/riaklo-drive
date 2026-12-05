import { ok, problem, type Result } from '../drive.ts';

export const MAX_QUERY_LENGTH = 120;

// Stored names are NFC, at most 120 characters and free of control characters (see nameOf).
// A blank query means the member has not searched yet, so it is not an error.
export function parseSearchQuery(params: URLSearchParams): Result<string | undefined> {
  const values = params.getAll('q');
  if (values.length > 1) return problem('searchInvalid');
  const query = (values[0] ?? '').trim();
  if (!query) return ok(undefined);
  const normalized = query.normalize('NFC');
  if (normalized.length > MAX_QUERY_LENGTH || /\p{Cc}/u.test(normalized)) return problem('searchInvalid');
  return ok(normalized);
}

// Match the query anywhere in a name. SQLite's LIKE folds ASCII case only, so letters
// outside ASCII match by exact (NFC) spelling. Escape the wildcards so they match themselves.
export function containsPattern(query: string) {
  return `%${query.replace(/[\\%_]/g, '\\$&')}%`;
}
