import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { AwsV4Signer } from 'aws4fetch';

const endpoint = 'https://fixtures.invalid';
const prefix = '/drive-fixtures/lanes/drivebetareplay/';
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const tag = (bytes) => '"' + sha256(bytes) + '"';

function xml(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/xml' }).end(body);
}

function error(response, status, code) {
  xml(response, status, `<Error><Code>${code}</Code><Message>Fixture response</Message></Error>`);
}

async function verifySignedNoStore(request, url, access, secret) {
  assert.equal(request.headers['cache-control'], 'no-store', 'Missing Cache-Control: no-store');
  const query = request.method === 'GET';
  const authorization = request.headers.authorization;
  const header = /^AWS4-HMAC-SHA256 Credential=([^,]+), SignedHeaders=([^,]+), Signature=([a-f0-9]{64})$/.exec(authorization ?? '');
  const credential = query ? url.searchParams.get('X-Amz-Credential') : header?.[1];
  const signedHeaders = query ? url.searchParams.get('X-Amz-SignedHeaders') : header?.[2];
  const signature = query ? url.searchParams.get('X-Amz-Signature') : header?.[3];
  const datetime = query ? url.searchParams.get('X-Amz-Date') : request.headers['x-amz-date'];
  assert.ok(datetime && /^\d{8}T\d{6}Z$/.test(datetime), 'Missing or invalid SigV4 date');
  assert.equal(credential, `${access}/${datetime.slice(0, 8)}/test/s3/aws4_request`, 'Unexpected SigV4 credential');
  assert.ok(signedHeaders && /^[a-z0-9-]+(?:;[a-z0-9-]+)*$/.test(signedHeaders), 'Missing SigV4 signed headers');
  assert.match(signature ?? '', /^[a-f0-9]{64}$/, 'Missing SigV4 signature');
  if (query) {
    assert.ok(!authorization, 'GET presigned request must not carry Authorization header');
    assert.equal(url.searchParams.get('X-Amz-Algorithm'), 'AWS4-HMAC-SHA256');
    assert.equal(url.searchParams.get('X-Amz-Expires'), '60');
  }
  const names = signedHeaders.split(';');
  assert.ok(names.includes('cache-control') && names.includes('host'), 'cache-control and host must be signed');
  const headers = new Headers();
  for (const name of names) {
    if (name === 'host') continue;
    const raw = request.headers[name];
    const value = Array.isArray(raw) ? raw.join(', ') : raw;
    assert.ok(value !== undefined, `Missing signed header ${name}`);
    headers.set(name, value);
  }
  const canonicalUrl = new URL(url.toString());
  canonicalUrl.searchParams.delete('X-Amz-Signature');
  const signer = new AwsV4Signer({
    url: canonicalUrl, method: request.method, headers, datetime, service: 's3', region: 'test',
    accessKeyId: access, secretAccessKey: secret, signQuery: query, allHeaders: true
  });
  assert.equal(signer.signedHeaders, signedHeaders, 'SignedHeaders mismatch');
  assert.equal(await signer.signature(), signature, 'Invalid SigV4 signature');
}

export function s3Fixture(access, secret) {
  assert.ok(secret, 's3Fixture requires signing secret');
  const uploads = new Map();
  const objects = new Map();
  const faults = new Map();
  const hits = new Map();
  let fixtureError;
  const consume = (fault) => {
    if (!faults.delete(fault)) return false;
    hits.set(fault, (hits.get(fault) ?? 0) + 1);
    return true;
  };

  async function handle(request, response) {
    const url = new URL(request.url, endpoint);
    const { pathname, searchParams: query } = url;
    const key = pathname.slice(prefix.length);
    const method = request.method;
    const id = query.get('uploadId');
    assert.ok(pathname.startsWith(prefix) && /^[a-f0-9-]{36}$/.test(key), 'Unexpected S3 key');
    await verifySignedNoStore(request, url, access, secret);
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);

    if (method === 'POST' && query.has('uploads')) {
      const uploadId = randomUUID();
      uploads.set(uploadId, { key, parts: new Map() });
      return xml(response, 200, `<InitiateMultipartUploadResult><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`);
    }
    if (id !== null) {
      const upload = uploads.get(id);
      if (!upload || upload.key !== key) return error(response, 404, 'NoSuchUpload');
      const { parts } = upload;
      if (method === 'PUT') {
        assert.equal(sha256(bytes), request.headers['x-amz-content-sha256']);
        const part = Number(query.get('partNumber'));
        if (consume('dropped_part')) return error(response, 503, 'SlowDown');
        parts.set(part, bytes);
        if (consume('aborted_connection')) return request.socket.destroy();
        return response.writeHead(200, { etag: tag(bytes) }).end();
      }
      if (method === 'DELETE') {
        if (consume('abort_5xx')) return error(response, 503, 'ServiceUnavailable');
        uploads.delete(id);
        return response.writeHead(204).end();
      }
      assert.equal(method, 'POST');
      if (consume('complete_5xx')) return error(response, 503, 'ServiceUnavailable');
      const ordered = [...parts].sort(([a], [b]) => a - b);
      const manifest = '<CompleteMultipartUpload>' + ordered.map(([part, data]) =>
        `<Part><PartNumber>${part}</PartNumber><ETag>${tag(data)}</ETag></Part>`
      ).join('') + '</CompleteMultipartUpload>';
      if (!ordered.length || bytes.toString() !== manifest) return error(response, 400, 'InvalidPart');
      const object = Buffer.concat(ordered.map(([, data]) => data));
      objects.set(key, object);
      uploads.delete(id);
      if (consume('completion_reply_lost')) return request.socket.destroy();
      return xml(response, 200, `<CompleteMultipartUploadResult><ETag>${tag(object)}</ETag></CompleteMultipartUploadResult>`);
    }
    if (method === 'PUT') {
      assert.equal(bytes.length, 0, 'Expected empty object');
      objects.set(key, bytes);
      return response.writeHead(200, { etag: tag(bytes) }).end();
    }
    if (method === 'DELETE') {
      if (consume('delete_5xx')) return error(response, 503, 'ServiceUnavailable');
      objects.delete(key);
      return response.writeHead(204).end();
    }
    const object = objects.get(key);
    if (!object) return error(response, 404, 'NoSuchKey');
    if (method === 'GET' && consume('delayed_504')) {
      await setTimeout(125);
      return error(response, 504, 'GatewayTimeout');
    }
    assert.ok(method === 'GET' || method === 'HEAD', 'Unexpected S3 operation');
    return response.writeHead(200, {
      'content-type': 'application/octet-stream', 'content-length': object.length
    }).end(method === 'HEAD' ? undefined : object);
  }

  return {
    endpoint,
    outboundService: {
      async node(request, response) {
        try {
          await handle(request, response);
        } catch (cause) {
          fixtureError ??= cause;
          response.destroy();
        }
      }
    },
    arm(fault) { faults.set(fault, true); },
    inventory() {
      if (fixtureError) throw fixtureError;
      return {
        uploads: uploads.size, parts: [...uploads.values()].reduce((sum, upload) => sum + upload.parts.size, 0),
        objects: objects.size
      };
    },
    storedBytes() {
      if (fixtureError) throw fixtureError;
      return {
        objects: [...objects.values()].reduce((sum, bytes) => sum + bytes.length, 0),
        parts: [...uploads.values()].flatMap(({ parts }) => [...parts.values()])
          .reduce((sum, bytes) => sum + bytes.length, 0)
      };
    },
    hits() { return Object.fromEntries(hits); }
  };
}
