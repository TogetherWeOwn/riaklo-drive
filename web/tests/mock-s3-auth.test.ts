import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AwsV4Signer } from 'aws4fetch';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { mockS3Modules } from './fixtures/mock-s3.ts';

test('fixture storage verifies the signature and the signed no-store header', async (t) => {
  const credentials = { accessKeyId: 'fixture-access', secretAccessKey: 'fixture-signing-value' };
  const local = new Miniflare(convertV4MiniflareOptions({
    compatibilityDate: '2026-12-04',
    modules: await mockS3Modules(),
    durableObjects: { FIXTURES: { className: 'Fixture', useSQLite: true } },
    bindings: { MOCK_ACCESS_ID: credentials.accessKeyId, MOCK_SECRET_KEY: credentials.secretAccessKey, FIXTURE_PROFILE: 'stored' }
  }));
  t.after(() => local.dispose());
  const origin = 'http://fixture.invalid';
  const path = '/drive-fixtures/lanes/drivetransfers/' + crypto.randomUUID();
  let uploadId = '';
  const multipart = () => `?uploadId=${encodeURIComponent(uploadId)}`;
  const cases = [
    { method: 'PUT', status: 200, empty: true },
    { method: 'POST', status: 200, start: true },
    { method: 'PUT', status: 200, query: () => multipart() + '&partNumber=1', body: 'a' },
    {
      method: 'POST', status: 503, query: multipart,
      body: '<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>part-1</ETag></Part></CompleteMultipartUpload>'
    },
    { method: 'HEAD', status: 200 },
    { method: 'GET', status: 200 },
    { method: 'GET', status: 206, range: 'bytes=0-0' },
    { method: 'POST', status: 200, start: true },
    { method: 'DELETE', status: 204, query: multipart },
    { method: 'DELETE', status: 204 }
  ];
  for (const { method, status, empty, start, query, body, range } of cases) {
    const suffix = query?.() ?? (start ? '?uploads' : method === 'GET' ? '?X-Amz-Expires=60' : '');
    const url = origin + path + suffix;
    const sign = async (cacheControl?: string, datetime?: string) => {
      const headers = new Headers();
      if (cacheControl) headers.set('cache-control', cacheControl);
      if (empty) headers.set('x-amz-content-sha256', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
      return new AwsV4Signer({
        ...credentials, method, url, headers, datetime, service: 's3', region: 'test',
        signQuery: method === 'GET', allHeaders: true
      }).sign();
    };
    const send = async (signed: Awaited<ReturnType<typeof sign>>) => {
      const headers = new Headers(signed.headers);
      if (range) headers.set('range', range);
      return local.dispatchFetch(signed.url.toString(), { method, headers, body });
    };
    const unsigned = await sign();
    assert.equal((await send(unsigned)).status, 403, `${method} ${suffix}: missing header`);
    unsigned.headers.set('cache-control', 'no-store');
    assert.equal((await send(unsigned)).status, 403, `${method} ${suffix}: header omitted from signature`);
    const wrong = await sign('no-cache');
    wrong.headers.set('cache-control', 'no-store');
    assert.equal((await send(wrong)).status, 403, `${method} ${suffix}: wrong signature`);
    const valid = await sign('no-store');
    if (method === 'GET') assert.equal(valid.url.searchParams.get('X-Amz-Expires'), '60');
    const response = await send(valid);
    assert.equal(response.status, status, `${method} ${suffix}: valid signature`);
    const payload = await response.text();
    if (start) {
      uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(payload)?.[1] ?? '';
      assert.ok(uploadId);
    }
    if (method === 'GET') assert.equal(payload, 'a', 'the completed fixture object was served');
    const old = new Date(Date.now() - 3_600_000).toISOString().replace(/[:-]|\.\d{3}/g, '');
    assert.equal((await send(await sign('no-store', old))).status, 403, `${method} ${suffix}: stale signature`);
    if (method !== 'GET') {
      valid.headers.set('authorization', valid.headers.get('authorization')!.replace('SignedHeaders=', 'SignedHeaders=;'));
      assert.equal((await send(valid)).status, 403, `${method} ${suffix}: invalid signed-header name`);
    }
  }
});
