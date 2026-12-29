import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { uploadFile, UploadError, type UploadAttempt } from '../src/lib/upload.ts';

test('retry resumes at the first unacknowledged part', async () => {
  const attempt: UploadAttempt = { file: new File(['abcde'], 'fixture.txt'), id: 'key', parent: null, sent: 0 };
  const requests: string[] = [];
  let failed = false;
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    if (init?.method === 'POST') {
      const { operation } = JSON.parse(String(init.body));
      requests.push(operation);
      return Response.json(operation === 'start' ? { id: 'key', partBytes: 2 } : { name: 'fixture.txt' });
    }
    requests.push(url);
    if (url.endsWith('/2') && !failed) {
      failed = true;
      return Response.json({ message: 'Test failure', requestId: 'test-request' }, { status: 503 });
    }
    return Response.json(null);
  };
  await assert.rejects(uploadFile(attempt, () => {}, fetcher), (error) =>
    error instanceof UploadError && error.step === 'transfer' && error.requestId === 'test-request'
  );
  assert.equal(attempt.sent, 2);
  assert.equal((await uploadFile(attempt, () => {}, fetcher)).name, 'fixture.txt');
  assert.deepEqual(requests, ['start', '/api/upload/key/1', '/api/upload/key/2', '/api/upload/key/2', '/api/upload/key/3', 'complete']);
});

test('a resumed file verifies accepted chunks locally and sends only missing parts', async () => {
  const acceptedPartDigests = [createHash('sha256').update('ab').digest('base64')];
  const requests: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    if (init?.method === 'POST') {
      const { operation } = JSON.parse(String(init.body));
      requests.push(operation);
      return Response.json(operation === 'start'
        ? { id: 'key', partBytes: 2, acceptedPartDigests }
        : { name: 'fixture.txt' });
    }
    requests.push(String(input));
    return Response.json(null);
  };
  const attempt = { id: 'key', parent: null, sent: 0 };
  await assert.rejects(uploadFile({ ...attempt, file: new File(['axcde'], 'fixture.txt') }, () => {}, fetcher),
    (error) => error instanceof UploadError && error.problem === 'partMismatch');
  assert.deepEqual(requests.splice(0), ['start']);
  const progress: number[] = [];
  await uploadFile({ ...attempt, file: new File(['abcde'], 'fixture.txt') }, (sent) => progress.push(sent), fetcher);
  assert.deepEqual(requests, ['start', '/api/upload/key/2', '/api/upload/key/3', 'complete']);
  assert.deepEqual(progress, [2, 4, 5]);
});


test('a connection failure names the upload step and retries with the same ticket', async () => {
  const attempt = { file: new File([], 'empty.txt'), id: 'key', parent: null, sent: 0 };
  const requests: string[] = [];
  const fetcher: typeof fetch = async (_url, init) => {
    const { operation } = JSON.parse(String(init?.body));
    requests.push(operation);
    if (operation === 'start') return Response.json({ id: 'key', partBytes: 2 });
    if (requests.length === 2) throw new TypeError('Connection lost');
    return Response.json({ name: 'empty.txt' });
  };
  await assert.rejects(uploadFile(attempt, () => {}, fetcher), (error) =>
    error instanceof UploadError && error.step === 'finish' && error.requestId === null
  );
  assert.equal((await uploadFile(attempt, () => {}, fetcher)).name, 'empty.txt');
  assert.deepEqual(requests, ['start', 'complete', 'complete']);
});

test('start reply exposes reserved quota before a connection loss and retains it for retry', async () => {
  const quota = { used: 7, reserved: 5, limit: 100, readAt: 1 };
  const attempt: UploadAttempt = { file: new File(['abcde'], 'fixture.txt'), id: 'key', parent: null, sent: 0 };
  const observed: unknown[] = [];
  const fetcher: typeof fetch = async (_url, init) => {
    if (init?.method === 'POST') return Response.json({ id: 'key', partBytes: 2, quota });
    throw new TypeError('Connection lost');
  };
  await assert.rejects(uploadFile(attempt, () => observed.push(attempt.ticket?.quota), fetcher),
    (error) => error instanceof UploadError && error.status === 0);
  assert.deepEqual(observed, [quota]);
  assert.deepEqual(attempt.ticket?.quota, quota);
  assert.equal(await attempt.file.text(), 'abcde');
});
