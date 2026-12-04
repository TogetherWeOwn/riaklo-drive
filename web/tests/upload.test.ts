import assert from 'node:assert/strict';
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
    error instanceof UploadError && error.requestId === 'test-request'
  );
  assert.equal(attempt.sent, 2);
  assert.equal((await uploadFile(attempt, () => {}, fetcher)).name, 'fixture.txt');
  assert.deepEqual(requests, ['start', '/api/upload/key/1', '/api/upload/key/2', '/api/upload/key/2', '/api/upload/key/3', 'complete']);
});
