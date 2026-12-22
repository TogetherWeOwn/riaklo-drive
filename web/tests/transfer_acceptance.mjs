import assert from 'node:assert/strict';
import { createCipheriv, createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { cancelUpload, UploadError, uploadFile } from '../src/lib/upload.ts';
import { PART_BYTES } from '../src/lib/transfer-limits.ts';

const PAIRS = 200;
const HOSTED_TTFB_MS = 750;
const sha256 = (bytes, encoding = 'hex') => createHash('sha256').update(bytes).digest(encoding);

function fixture(index, size) {
  // The bytes must not repeat, or a part sent from the wrong offset still matches.
  const key = createHash('sha256').update(String(index)).digest();
  return createCipheriv('aes-256-ctr', key, Buffer.alloc(16)).update(Buffer.alloc(size));
}

function sample(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const at = (fraction) => Number(sorted[Math.ceil(sorted.length * fraction) - 1].toFixed(2));
  return { p50: at(.5), p95: at(.95), max: at(1) };
}

export async function member(origin, key, timeout = 30_000) {
  let cookie;
  const send = async (path, init = {}) => {
    const headers = new Headers(init.headers);
    headers.set('origin', origin);
    if (cookie) headers.set('cookie', cookie);
    const response = await fetch(origin + path, { ...init, headers, redirect: 'manual', signal: AbortSignal.timeout(timeout) });
    const requestId = response.headers.get('x-request-id');
    assert.match(requestId ?? '', /^[a-f0-9-]{36}$/, 'Missing request ID');
    if (!response.ok && path.startsWith('/api/upload')) {
      assert.equal((await response.clone().json()).requestId, requestId);
    }
    return response;
  };
  const signedIn = await send('/?/signIn', {
    method: 'POST', headers: { accept: 'text/html' }, body: new URLSearchParams({ previewKey: key })
  });
  assert.equal(signedIn.status, 303, 'Synthetic sign-in failed');
  cookie = signedIn.headers.getSetCookie().find((value) => /^(?:__Host-)?drive_session=/.test(value))?.split(';')[0];
  assert.ok(cookie, 'Synthetic session cookie missing');
  await signedIn.body?.cancel();
  return send;
}

async function command(send, operation, id, fields = {}) {
  const response = await send('/api/upload', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ operation, id, ...fields })
  });
  assert.equal(response.status, 200, 'Upload operation failed: ' + operation);
  return response.json();
}

function begin(send, { id, file }) {
  return command(send, 'start', id, { name: file.name, size: file.size, parent: null });
}

function attemptFor(index, bytes) {
  const id = randomUUID();
  return { id, file: new File([bytes], `transfer-${index}-${id}.bin`), parent: null, sent: 0 };
}

async function put(send, id, number, bytes) {
  const response = await send(`/api/upload/${id}/${number}`, { method: 'PUT', body: bytes });
  assert.equal(response.status, 200, 'Part upload failed');
  await response.json();
}

async function uploadFailure(operation, step) {
  let requestId;
  await assert.rejects(operation, (error) => {
    assert.ok(error instanceof UploadError);
    assert.equal(error.step, step);
    assert.equal(error.status, 503);
    assert.equal(error.problem, 'unavailable');
    assert.match(error.message, /try again/i);
    assert.match(error.requestId ?? '', /^[a-f0-9-]{36}$/);
    requestId = error.requestId;
    return true;
  });
  return requestId;
}

async function download(send, id, bytes) {
  const started = performance.now();
  const response = await send('/api/download/' + id);
  assert.equal(response.status, 200, 'Download failed');
  assert.equal(response.headers.get('content-length'), String(bytes.length));
  let ttfb;
  let received = 0;
  const hash = createHash('sha256');
  for await (const chunk of response.body) {
    ttfb ??= performance.now() - started;
    received += chunk.length;
    hash.update(chunk);
  }
  assert.equal(received, bytes.length);
  assert.equal(hash.digest('hex'), sha256(bytes), 'Download SHA-256 mismatch');
  assert.ok(ttfb !== undefined);
  return { ttfb, download: performance.now() - started, bytes: received };
}

async function workload(origin, keys, local, pending) {
  assert.match(origin, local ? /^http:\/\/127\.0\.0\.1:\d+$/ :
    /^https:\/\/ts-riaklo-drivebetareplay-web\.[a-z0-9-]+\.workers\.dev$/);
  const started = new Date();
  const send = await member(origin, keys.PREVIEW_KEY);
  const faultRequests = {};
  const results = [];
  const ignoreProgress = () => {};
  const createAttempt = (index, bytes) => {
    const attempt = attemptFor(index, bytes);
    pending.add(attempt.id);
    return attempt;
  };

  const bytes = fixture(0, PART_BYTES + 31);
  const resume = createAttempt(0, bytes);
  const uploadStarted = performance.now();
  resume.ticket = await begin(send, resume);
  assert.equal(resume.ticket.partBytes, PART_BYTES);
  await put(send, resume.id, 1, bytes.subarray(0, PART_BYTES));
  if (local) {
    local.arm('dropped_part');
    resume.sent = PART_BYTES;
    faultRequests.dropped_part = await uploadFailure(uploadFile(resume, ignoreProgress, send), 'transfer');
    assert.deepEqual(local.inventory(), { uploads: 1, parts: 1, objects: 0 });
  }
  const returning = await member(origin, keys.PREVIEW_KEY);
  const resumed = { ...resume, ticket: undefined, sent: 0 };
  const progress = [];
  let sentParts = 0;
  const tracked = (path, init) => {
    if (init?.method === 'PUT') {
      sentParts++;
      assert.equal(path, `/api/upload/${resumed.id}/2`);
    }
    return returning(path, init);
  };
  const resumeUpload = () => uploadFile(resumed, (sent) => progress.push(sent), tracked);
  if (local) {
    local.arm('complete_5xx');
    faultRequests.complete_5xx = await uploadFailure(resumeUpload(), 'finish');
  }
  const published = await resumeUpload();
  pending.delete(resume.id);
  assert.equal(progress[0], PART_BYTES, 'Resume did not verify and skip the accepted first part');
  assert.equal(sentParts, 1);
  assert.deepEqual(resumed.ticket.acceptedPartDigests, [sha256(bytes.subarray(0, PART_BYTES), 'base64')]);
  assert.equal(published.id, resume.id);
  assert.equal(published.size, bytes.length);
  assert.deepEqual(await command(returning, 'complete', resume.id), published);
  const replay = { ...resume, ticket: undefined, sent: 0 };
  assert.deepEqual(await uploadFile(replay, ignoreProgress, (path, init) => {
    assert.equal(path, '/api/upload');
    assert.equal(JSON.parse(init.body).operation, 'start');
    return returning(path, init);
  }), published);
  const changed = await returning('/api/upload', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ operation: 'start', id: resume.id, name: resume.file.name, parent: null, size: bytes.length + 1 })
  });
  assert.equal(changed.status, 409);
  await changed.body?.cancel();
  const listing = await returning('/', { headers: { accept: 'text/html' } });
  assert.equal(listing.status, 200);
  const page = await listing.text();
  assert.match(page, /static\.cloudflareinsights\.com\/beacon\.min\.js/);
  assert.equal(page.split(`>${resume.file.name}</span>`).length - 1, 1,
    'Resume did not publish exactly one visible file');
  const multipartUpload = performance.now() - uploadStarted;
  if (local) {
    local.arm('delayed_504');
    const before = performance.now();
    const response = await returning('/api/download/' + resume.id, { headers: { accept: 'text/html' } });
    assert.equal(response.status, 503);
    const body = await response.text();
    faultRequests.delayed_504 = response.headers.get('x-request-id');
    assert.ok(body.includes(faultRequests.delayed_504));
    assert.match(body, /Try the download again/);
    assert.ok(performance.now() - before >= 100, 'S3 latency was not observed');
  }
  results.push({ upload: multipartUpload, ...await download(returning, resume.id, bytes) });

  async function pair(index) {
    const payload = fixture(index, 32_768 + index);
    const attempt = createAttempt(index, payload);
    const before = performance.now();
    if (index === 1 && local) {
      local.arm('aborted_connection');
      faultRequests.aborted_connection = await uploadFailure(uploadFile(attempt, ignoreProgress, send), 'transfer');
      assert.deepEqual(local.inventory(), { uploads: 1, parts: 1, objects: 1 });
    }
    const complete = await uploadFile(attempt, ignoreProgress, send);
    pending.delete(attempt.id);
    assert.equal(complete.id, attempt.id);
    assert.equal(complete.size, payload.length);
    return { upload: performance.now() - before, ...await download(send, attempt.id, payload) };
  }
  results.push(await pair(1));
  for (let index = 2; index < PAIRS; index += 8) {
    const batch = Array.from({ length: Math.min(8, PAIRS - index) }, (_, offset) => pair(index + offset));
    // Let every in-flight transfer settle before a failing hosted run starts cleanup.
    const settled = await Promise.allSettled(batch);
    for (const result of settled) {
      if (result.status === 'rejected') throw result.reason;
      results.push(result.value);
    }
  }

  const abandoned = createAttempt('abandoned', bytes);
  await begin(send, abandoned);
  await put(send, abandoned.id, 1, bytes.subarray(0, PART_BYTES));
  if (local) {
    local.arm('abort_5xx');
    faultRequests.abort_5xx = await uploadFailure(cancelUpload(abandoned, send), 'discard');
    assert.deepEqual(local.inventory(), { uploads: 1, parts: 1, objects: PAIRS });
    await local.sweep(abandoned.id, bytes.length);
  } else {
    await cancelUpload(abandoned, send);
  }
  pending.delete(abandoned.id);
  const discarded = await send('/api/download/' + abandoned.id);
  assert.equal(discarded.status, 404);
  await discarded.body?.cancel();

  const verifiedBytes = results.reduce((sum, result) => sum + result.bytes, 0);
  let inventory;
  if (local) {
    inventory = local.inventory();
    assert.deepEqual(inventory, { uploads: 0, parts: 0, objects: PAIRS });
    assert.deepEqual(local.hits(), Object.fromEntries(Object.keys(faultRequests).map((fault) => [fault, 1])));
    assert.equal(new Set(Object.values(faultRequests)).size, 5);
    await local.checkUsage(PAIRS, verifiedBytes);
  }
  return {
    mode: local ? 'local' : 'hosted', from_utc: started.toISOString(), to_utc: new Date().toISOString(),
    verified_pairs: results.length, transfers_completed: results.length * 2, verified_bytes: verifiedBytes,
    upload_ms: sample(results.map((result) => result.upload)),
    download_ttfb_ms: sample(results.map((result) => result.ttfb)),
    download_ms: sample(results.map((result) => result.download)),
    ...(local ? { fault_request_ids: faultRequests, orphan_parts: inventory.parts, reserved_bytes: 0 } : {})
  };
}

export async function proveTransfers(origin, keys, local) {
  const pending = new Set();
  try {
    return await workload(origin, keys, local, pending);
  } catch (workloadError) {
    if (local || !pending.size) throw workloadError;
    const cleanupErrors = [];
    try {
      const send = await member(origin, keys.PREVIEW_KEY);
      for (const id of pending) {
        try {
          await cancelUpload({ id }, send);
        } catch (error) {
          if (!(error instanceof UploadError && error.status === 404)) cleanupErrors.push(error);
        }
      }
    } catch (error) {
      cleanupErrors.push(error);
    }
    if (cleanupErrors.length) {
      throw new AggregateError([workloadError, ...cleanupErrors], 'Hosted transfer and cleanup failed');
    }
    throw workloadError;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { PREVIEW_KEY, TRANSFER_TEST_URL, TRANSFER_TEST_SHA } = process.env;
  assert.ok(PREVIEW_KEY && /^[a-f0-9]{40}$/.test(TRANSFER_TEST_SHA ?? ''));
  assert.match(TRANSFER_TEST_URL ?? '', /^https:\/\/ts-riaklo-drivebetareplay-web\.[a-z0-9-]+\.workers\.dev$/);
  const health = await fetch(TRANSFER_TEST_URL + '/health', { redirect: 'error', signal: AbortSignal.timeout(10_000) });
  assert.equal((await health.json()).revision, TRANSFER_TEST_SHA);
  const report = await proveTransfers(TRANSFER_TEST_URL, { PREVIEW_KEY });
  console.log(JSON.stringify(report));
  if (report.download_ttfb_ms.p95 > HOSTED_TTFB_MS) {
    console.error(`Hosted download p95 TTFB exceeded ${HOSTED_TTFB_MS} ms`);
    process.exitCode = 1;
  }
}
