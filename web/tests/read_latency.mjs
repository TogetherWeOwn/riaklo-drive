import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const folder = '00000000-0000-4000-8000-000000000001';
const file = Buffer.alloc(128 * 1024, 97);

function summarize(samples) {
  const sorted = samples.toSorted((a, b) => a - b);
  const percentile = (fraction) => Number(sorted[Math.ceil(sorted.length * fraction) - 1].toFixed(2));
  return { count: sorted.length, p50: percentile(.5), p95: percentile(.95), max: percentile(1) };
}

export async function measureReads(origin, previewKey, { sampleCount, itemCount }) {
  let colo;
  function send(path, options = {}) {
    return fetch(origin + path, { ...options, redirect: 'manual', signal: AbortSignal.timeout(15_000) });
  }

  async function signIn() {
    const response = await send('/?/signIn', {
      method: 'POST', headers: { origin, accept: 'text/html' },
      body: new URLSearchParams({ previewKey })
    });
    assert.equal(response.status, 303,
      `Synthetic sign-in failed (request ${response.headers.get('x-request-id')}, ray ${response.headers.get('cf-ray')})`);
    const cookie = response.headers.getSetCookie().find((value) => /^(?:__Host-)?drive_session=/.test(value));
    assert.ok(cookie, 'Synthetic session cookie missing');
    await response.body?.cancel();
    return cookie.split(';')[0];
  }

  const id = randomUUID();
  const cookie = await signIn();
  async function command(operation, fields = {}) {
    const response = await send('/api/upload', {
      method: 'POST', headers: { cookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ operation, id, ...fields })
    });
    assert.equal(response.status, 200, `Fixture upload ${operation} failed`);
    await response.json();
  }
  await command('start', { name: `Latency fixture ${id}.bin`, size: file.length, parent: null });
  const part = await send(`/api/upload/${id}/1`, { method: 'PUT', headers: { cookie, origin }, body: file });
  assert.equal(part.status, 200, 'Fixture upload part failed');
  await part.json();
  await command('complete');

  async function list(cookie) {
    const start = performance.now();
    const response = await send(`/__data.json?folder=${folder}&x-sveltekit-invalidated=11`, { headers: { cookie } });
    assert.equal(response.status, 200, 'Folder API failed');
    colo = response.headers.get('cf-ray')?.split('-').at(-1);
    const body = await response.text();
    const elapsed = performance.now() - start;
    assert.match(body, new RegExp(`Fixture ${String(itemCount).padStart(4, '0')}\\.txt`));
    assert.equal((body.match(/Fixture \d{4}\.txt/g) ?? []).length, 50, 'Unexpected first page size');
    return elapsed;
  }

  async function download(cookie, etag) {
    const headers = etag ? { cookie, 'if-none-match': etag } : { cookie };
    const start = performance.now();
    const response = await send(`/api/download/${id}`, { headers });
    const firstHeaders = performance.now() - start;
    assert.equal(response.status, etag ? 304 : 200, 'Authorized download failed');
    if (etag) return { elapsed: firstHeaders };
    const reader = response.body.getReader();
    const first = await reader.read();
    const elapsed = performance.now() - start;
    assert.equal(first.done, false, 'Download body was empty');
    const chunks = [first.value];
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) chunks.push(chunk.value);
    const complete = performance.now() - start;
    assert.ok(Buffer.concat(chunks).equals(file), 'Download body differed from the fixture');
    const tag = response.headers.get('etag');
    assert.ok(tag, 'Download validator missing');
    return { elapsed, complete, tag };
  }

  const coldFolder = [], warmFolder = [], coldDownload = [], warmDownload = [], revalidated = [];
  const coldComplete = [], warmComplete = [];
  for (let i = 0; i < sampleCount; i++) {
    const folderCookie = await signIn();
    coldFolder.push(await list(folderCookie));
    warmFolder.push(await list(folderCookie));
    const downloadCookie = await signIn();
    const first = await download(downloadCookie);
    const repeat = await download(downloadCookie);
    coldDownload.push(first.elapsed);
    warmDownload.push(repeat.elapsed);
    coldComplete.push(first.complete);
    warmComplete.push(repeat.complete);
    revalidated.push((await download(downloadCookie, first.tag)).elapsed);
  }
  return {
    itemCount, colo, folder: { cold: summarize(coldFolder), warm: summarize(warmFolder) },
    download: { cold: summarize(coldDownload), warm: summarize(warmDownload), revalidated: summarize(revalidated) },
    completion: { cold: summarize(coldComplete), warm: summarize(warmComplete) }
  };
}

// Time the member-scoped name search API. Each session signs in once, so its first request is
// cold, then repeats a one-hit query and a 50-hit first page that carries each hit's folder path.
export async function measureSearch(origin, previewKey, { sessions, repeats, itemCount, pauseMs = 0 }) {
  let colo;
  const narrow = `fixture ${String(itemCount).padStart(4, '0')}.txt`;
  const cold = [], warm = [], broad = [];

  async function signIn() {
    const response = await fetch(origin + '/?/signIn', {
      method: 'POST', headers: { origin, accept: 'text/html' }, redirect: 'manual',
      body: new URLSearchParams({ previewKey }), signal: AbortSignal.timeout(15_000)
    });
    assert.equal(response.status, 303,
      `Synthetic sign-in failed (request ${response.headers.get('x-request-id')}, ray ${response.headers.get('cf-ray')})`);
    const cookie = response.headers.getSetCookie().find((value) => /^(?:__Host-)?drive_session=/.test(value));
    assert.ok(cookie, 'Synthetic session cookie missing');
    await response.body?.cancel();
    return cookie.split(';')[0];
  }

  async function search(cookie, query, expectedHits) {
    const start = performance.now();
    const response = await fetch(`${origin}/api/search?q=${encodeURIComponent(query)}`, {
      headers: { cookie }, signal: AbortSignal.timeout(15_000)
    });
    const body = await response.text();
    const elapsed = performance.now() - start;
    assert.equal(response.status, 200, `Search API failed (request ${response.headers.get('x-request-id')})`);
    colo = response.headers.get('cf-ray')?.split('-').at(-1);
    const listing = JSON.parse(body);
    assert.equal(listing.hits.length, expectedHits, 'Unexpected search result count');
    assert.ok(listing.hits.every((hit) => hit.path.length <= 1), 'Unexpected search hit path');
    assert.ok(listing.hits.filter((hit) => hit.path[0]?.name === 'Fixture files').length >= expectedHits - 1,
      'Search hits lost their folder path');
    assert.equal(!!listing.next, expectedHits === 50, 'Unexpected search page cursor');
    return elapsed;
  }

  for (let session = 0; session < sessions; session++) {
    if (session && pauseMs) await new Promise((resolve) => setTimeout(resolve, pauseMs));
    const cookie = await signIn();
    cold.push(await search(cookie, narrow, 1));
    for (let i = 0; i < repeats; i++) {
      warm.push(await search(cookie, narrow, 1));
      broad.push(await search(cookie, 'FIXTURE', 50));
    }
  }
  return { itemCount, colo, search: { cold: summarize(cold), warm: summarize(warm), broad: summarize(broad) } };
}

export function checkSearchBudget(report) {
  for (const phase of ['cold', 'warm', 'broad']) {
    const p95 = report.search[phase].p95;
    assert.ok(p95 <= 200, `${phase} search API p95 ${p95} ms exceeded 200 ms`);
  }
}

export function checkReadBudgets(report) {
  for (const phase of ['cold', 'warm']) {
    const folderP95 = report.folder[phase].p95;
    const downloadP95 = report.download[phase].p95;
    assert.ok(folderP95 <= 200, `${phase} folder API p95 ${folderP95} ms exceeded 200 ms`);
    assert.ok(downloadP95 <= 500, `${phase} download TTFB p95 ${downloadP95} ms exceeded 500 ms`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { TRANSFER_TEST_URL, PREVIEW_KEY, SEARCH_ITEM_COUNT } = process.env;
  assert.match(TRANSFER_TEST_URL ?? '', /^https:\/\/ts-[a-z0-9-]+-web\.[a-z0-9-]+\.workers\.dev$/);
  assert.ok(PREVIEW_KEY);
  if (process.argv.includes('--search')) {
    // Test sites rate-limit sign-in to 20 per minute, so pace the sessions.
    const report = await measureSearch(TRANSFER_TEST_URL, PREVIEW_KEY, {
      sessions: 15, repeats: 10, itemCount: Number(SEARCH_ITEM_COUNT ?? 150), pauseMs: 3500
    });
    console.log(JSON.stringify(report, null, 2));
    checkSearchBudget(report);
    process.exit(0);
  }
  const report = await measureReads(TRANSFER_TEST_URL, PREVIEW_KEY, { sampleCount: 40, itemCount: 150 });
  console.log(JSON.stringify(report, null, 2));
  checkReadBudgets(report);
}
