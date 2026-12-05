import assert from 'node:assert/strict';
import { test } from 'node:test';
import { containsPattern, MAX_QUERY_LENGTH, parseSearchQuery } from '../src/lib/server/search.ts';

const parse = (query: string) => parseSearchQuery(new URLSearchParams({ q: query }));

test('a search query is trimmed and normalized to the stored name form', () => {
  assert.deepEqual(parse('  Budget 2026  '), { ok: true, value: 'Budget 2026' });
  assert.deepEqual(parse('cafe\u0301'), { ok: true, value: 'caf\u00e9' });
  assert.deepEqual(parse('a'.repeat(MAX_QUERY_LENGTH)), { ok: true, value: 'a'.repeat(MAX_QUERY_LENGTH) });
});

test('a missing or blank query means no search yet and is not an error', () => {
  assert.deepEqual(parseSearchQuery(new URLSearchParams()), { ok: true, value: undefined });
  assert.deepEqual(parse(''), { ok: true, value: undefined });
  assert.deepEqual(parse('   \t '), { ok: true, value: undefined });
});

test('an over-long, repeated or control-character query is rejected', () => {
  const rejected = { ok: false, problem: 'searchInvalid' };
  assert.deepEqual(parse('a'.repeat(MAX_QUERY_LENGTH + 1)), rejected);
  assert.deepEqual(parse('bad\u0000name'), rejected);
  assert.deepEqual(parse('line\nbreak'), rejected);
  assert.deepEqual(parseSearchQuery(new URLSearchParams('q=one&q=two')), rejected);
});

test('wildcards and the escape character match themselves', () => {
  assert.equal(containsPattern('report'), '%report%');
  assert.equal(containsPattern('100%_done\\'), '%100\\%\\_done\\\\%');
});
