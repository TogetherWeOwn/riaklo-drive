import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';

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

export function s3Fixture(access) {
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
    const { pathname, searchParams: query } = new URL(request.url, endpoint);
    const key = pathname.slice(prefix.length);
    const method = request.method;
    const id = query.get('uploadId');
    assert.ok(pathname.startsWith(prefix) && /^[a-f0-9-]{36}$/.test(key), 'Unexpected S3 key');
    if (method === 'GET') {
      assert.equal(query.get('X-Amz-Credential')?.split('/')[0], access);
      assert.equal(query.get('X-Amz-Expires'), '60');
      assert.match(query.get('X-Amz-Signature') ?? '', /^[a-f0-9]{64}$/);
    } else {
      assert.ok(request.headers.authorization?.startsWith('AWS4-HMAC-SHA256 Credential=' + access + '/'),
        'Missing signed storage request');
    }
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
