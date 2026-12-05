import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { uploadFile, cancelUpload, UploadError } from '../src/lib/upload.ts';
import { PART_BYTES } from '../src/lib/transfer-limits.ts';
import { member } from './transfer_acceptance.mjs';

const { PREVIEW_KEY, TRANSFER_TEST_URL: origin, TRANSFER_TEST_SHA: revision } = process.env;
assert.ok(PREVIEW_KEY && /^[a-f0-9]{40}$/.test(revision ?? ''));
assert.match(origin ?? '', /^https:\/\/ts-riaklo-[a-z0-9]+-web\.[a-z0-9-]+\.workers\.dev$/);
const health = await fetch(origin + '/health', { redirect: 'error', signal: AbortSignal.timeout(10_000) });
assert.equal((await health.json()).revision, revision);

function remainingParts(size) {
  const parts = [];
  for (let offset = PART_BYTES; offset < size; offset += PART_BYTES) {
    parts.push(Buffer.alloc(Math.min(size - offset, PART_BYTES), parts.length + 2));
  }
  return { parts, blob: new Blob(parts) };
}

const sizes = [10_000_000, 100_000_000];
const tails = sizes.map(remainingParts);
const ignoreProgress = () => {};
const jobs = process.argv.includes('--smoke') ? 2 : 250;
const [send, reconnect] = await Promise.all([
  member(origin, PREVIEW_KEY, 180_000),
  member(origin, PREVIEW_KEY, 180_000)
]);
const from = new Date();
const counts = Object.fromEntries(sizes.map((size) => [size, {
  uploads: 0, downloads: 0, resumed_uploads: 0, replayed_publications: 0, resumed_downloads: 0,
  failures: 0, skipped_downloads: 0, hash_mismatches: 0
}]));

async function upload(file, id, interrupt) {
  const attempt = { id, file, parent: null, sent: 0 };
  if (!interrupt) return uploadFile(attempt, ignoreProgress, send);

  const rejectConnection = (step) => (error) =>
    error instanceof UploadError && error.step === step && error.status === 0;
  let lostPartReply = false;
  await assert.rejects(uploadFile(attempt, ignoreProgress, async (path, init) => {
    const response = await send(path, init);
    if (init.method === 'PUT' && response.ok) {
      await response.body?.cancel();
      lostPartReply = true;
      throw new TypeError('Simulated connection loss after part acceptance');
    }
    return response;
  }), rejectConnection('transfer'));
  assert.ok(lostPartReply);

  const listing = await reconnect('/', { headers: { accept: 'text/html' } });
  assert.equal(listing.status, 200);
  const page = await listing.text();
  assert.ok(page.includes('Resume upload ' + file.name), 'Pending upload missing after reload');
  assert.ok(page.includes('static.cloudflareinsights.com/beacon.min.js'), 'Missing Web Analytics beacon');

  const resumed = { id, file, parent: null, sent: 0 };
  let firstProgress;
  let firstPart;
  let lostCompleteReply = false;
  await assert.rejects(uploadFile(resumed, (sent) => { firstProgress ??= sent; }, async (path, init) => {
    if (init.method === 'PUT') firstPart ??= path;
    const response = await reconnect(path, init);
    if (init.method === 'POST' && JSON.parse(init.body).operation === 'complete' && response.ok) {
      await response.body?.cancel();
      lostCompleteReply = true;
      throw new TypeError('Simulated connection loss after publication');
    }
    return response;
  }), rejectConnection('finish'));
  assert.ok(lostCompleteReply);
  assert.equal(firstProgress, PART_BYTES);
  assert.equal(firstPart, `/api/upload/${id}/2`);
  counts[file.size].resumed_uploads++;

  const completed = await uploadFile({ id, file, parent: null, sent: 0 }, ignoreProgress, (path, init) => {
    assert.equal(path, '/api/upload');
    assert.equal(JSON.parse(init.body).operation, 'start');
    return reconnect(path, init);
  });
  counts[file.size].replayed_publications++;
  return completed;
}

async function download(id, size, digest, interrupt) {
  const path = '/api/download/' + id;
  const hash = createHash('sha256');
  const response = await send(path);
  assert.equal(response.status, 200, 'Download failed');
  assert.equal(response.headers.get('content-length'), String(size));
  let received = 0;
  for await (const chunk of response.body) {
    hash.update(chunk);
    received += chunk.length;
    if (interrupt && received >= PART_BYTES && received < size) break;
  }
  if (interrupt) {
    assert.ok(received > 0 && received < size, 'Download did not interrupt before the end');
    const etag = response.headers.get('etag');
    assert.ok(etag);
    const resumed = await reconnect(path, { headers: { range: `bytes=${received}-`, 'if-range': etag } });
    assert.equal(resumed.status, 206, 'Download did not accept the saved offset');
    assert.equal(resumed.headers.get('content-range'), `bytes ${received}-${size - 1}/${size}`);
    assert.equal(resumed.headers.get('etag'), etag);
    for await (const chunk of resumed.body) {
      hash.update(chunk);
      received += chunk.length;
    }
  }
  assert.equal(received, size);
  const actual = hash.digest('hex');
  if (actual !== digest) counts[size].hash_mismatches++;
  assert.equal(actual, digest, 'Download SHA-256 mismatch');
}

async function pair(index) {
  const size = sizes[index % sizes.length];
  // Give each object a distinct hash even when it has the same size as another file.
  const first = Buffer.alloc(PART_BYTES, index + 1);
  const tail = tails[index % sizes.length];
  const hash = createHash('sha256').update(first);
  for (const part of tail.parts) hash.update(part);
  const digest = hash.digest('hex');
  const result = counts[size];
  const id = randomUUID();
  const file = new File([first, tail.blob], `reliability-${id}.bin`);
  const interrupt = index % 10 < 2;
  try {
    const entry = await upload(file, id, interrupt);
    assert.equal(entry.id, id);
    assert.equal(entry.name, file.name);
    assert.equal(entry.size, size);
    result.uploads++;
  } catch (error) {
    result.failures++;
    result.skipped_downloads += 3;
    console.error('Upload', size, id, error);
    await cancelUpload({ id }, send).catch(() => {});
    return;
  }
  for (let read = 0; read < 3; read++) {
    try {
      await download(id, size, digest, interrupt && read === 0);
      result.downloads++;
      if (interrupt && read === 0) result.resumed_downloads++;
    } catch (error) {
      result.failures++;
      console.error('Download', size, id, error);
    }
  }
}

let next = 0;
await Promise.all(Array.from({ length: Math.min(12, jobs) }, async () => {
  while (next < jobs) await pair(next++);
}));
const entries = Object.values(counts);
const verified = entries.reduce((sum, { uploads, downloads }) => sum + uploads + downloads, 0);
const failures = entries.reduce((sum, result) => sum + result.failures, 0);
console.log(JSON.stringify({ revision, from_utc: from.toISOString(), to_utc: new Date().toISOString(),
  by_size: counts, attempted: verified + failures, successful: verified, failures }));
assert.ok(verified + failures >= jobs * 4 && verified / (verified + failures) >= 0.999);
const listing = await reconnect('/', { headers: { accept: 'text/html' } });
assert.equal(listing.status, 200);
assert.ok(!(await listing.text()).includes('aria-label="Resume upload '), 'An upload is still pending');
const interrupted = jobs === 2 ? 1 : 25;
for (const result of entries) {
  assert.equal(result.hash_mismatches, 0);
  assert.equal(result.resumed_uploads, interrupted);
  assert.equal(result.replayed_publications, interrupted);
  assert.equal(result.resumed_downloads, interrupted);
}
