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
    bindings: { MOCK_ACCESS_ID: credentials.accessKeyId, MOCK_SECRET_KEY: credentials.secretAccessKey }
  }));
  t.after(() => local.dispose());
  const origin = 'http://fixture.invalid';
  const path = '/drive-fixtures/lanes/drivetransfers/' + crypto.randomUUID();
  for (const [method, suffix, range] of [
    ['PUT', '', ''], ['POST', '?uploads', ''], ['PUT', '?uploadId=fixture&partNumber=1', ''],
    ['POST', '?uploadId=fixture', ''], ['DELETE', '?uploadId=fixture', ''],
    ['DELETE', '', ''], ['HEAD', '', ''], ['GET', '?X-Amz-Expires=60', ''],
    ['GET', '?X-Amz-Expires=60', 'bytes=0-9']
  ]) {
    const url = origin + path + suffix;
    const sign = async (cacheControl?: string, datetime?: string) => {
      const headers = new Headers();
      if (cacheControl) headers.set('cache-control', cacheControl);
      return new AwsV4Signer({
        ...credentials, method, url, headers, datetime, service: 's3', region: 'test',
        signQuery: method === 'GET', allHeaders: true
      }).sign();
    };
    const send = async (signed: Awaited<ReturnType<typeof sign>>) => {
      const headers = new Headers(signed.headers);
      if (range) headers.set('range', range);
      return local.dispatchFetch(signed.url.toString(), { method, headers });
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
    assert.notEqual((await send(valid)).status, 403, `${method} ${suffix}: valid signature`);
    const old = new Date(Date.now() - 3_600_000).toISOString().replace(/[:-]|\.\d{3}/g, '');
    assert.equal((await send(await sign('no-store', old))).status, 403, `${method} ${suffix}: stale signature`);
    if (method !== 'GET') {
      valid.headers.set('authorization', valid.headers.get('authorization')!.replace('SignedHeaders=', 'SignedHeaders=;'));
      assert.equal((await send(valid)).status, 403, `${method} ${suffix}: invalid signed-header name`);
    }
  }
});
