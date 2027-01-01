// Test double for one fixture. It records part metadata and generates the bytes
// on GET, so the mock can never retain user-uploaded file data. The one exception
// is the `stored` profile, which keeps small synthetic files byte for byte so a real
// browser can open them. Only the view proof test site sets it, never a real site.
import { DurableObject } from 'cloudflare:workers';
import { AwsV4Signer } from 'aws4fetch';

const FIRST_PART_BYTES = 5 * 1024 * 1024;
const STORED_LIMIT = 1.5 * 1024 * 1024;
const PARTS = [
  { size: FIRST_PART_BYTES, byte: 97, etag: 'part-a' },
  { size: 31, byte: 98, etag: 'part-b' }
];

function xml(status, body) {
  return new Response(body, { status, headers: { 'content-type': 'application/xml' } });
}

function s3error(status, code) {
  return xml(status, `<Error><Code>${code}</Code><Message>Fixture response</Message></Error>`);
}

async function signedNoStore(request, env) {
  if (!env.MOCK_ACCESS_ID || !env.MOCK_SECRET_KEY || request.headers.get('cache-control') !== 'no-store') return false;
  const url = new URL(request.url);
  const query = request.method === 'GET';
  const authorization = request.headers.get('authorization');
  const header = /^AWS4-HMAC-SHA256 Credential=([^,]+), SignedHeaders=([^,]+), Signature=([a-f0-9]{64})$/.exec(authorization ?? '');
  const credential = query ? url.searchParams.get('X-Amz-Credential') : header?.[1];
  const signedHeaders = query ? url.searchParams.get('X-Amz-SignedHeaders') : header?.[2];
  const signature = query ? url.searchParams.get('X-Amz-Signature') : header?.[3];
  const datetime = query ? url.searchParams.get('X-Amz-Date') : request.headers.get('x-amz-date');
  if (!datetime || !/^\d{8}T\d{6}Z$/.test(datetime) ||
      credential !== `${env.MOCK_ACCESS_ID}/${datetime.slice(0, 8)}/test/s3/aws4_request` ||
      !signedHeaders || !/^[a-z0-9-]+(?:;[a-z0-9-]+)*$/.test(signedHeaders) || !signature) return false;
  if (query && (authorization || url.searchParams.get('X-Amz-Algorithm') !== 'AWS4-HMAC-SHA256' ||
      url.searchParams.get('X-Amz-Expires') !== '60')) return false;
  const signedAt = Date.parse(datetime.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, '$1-$2-$3T$4:$5:$6Z'));
  const age = Date.now() - signedAt;
  if (!Number.isFinite(age) || age < -900_000 || age > (query ? 60_000 : 900_000)) return false;
  const names = signedHeaders.split(';');
  if (!names.includes('cache-control') || !names.includes('host')) return false;
  const headers = new Headers();
  for (const name of names) {
    if (name === 'host') continue;
    const value = request.headers.get(name);
    if (value === null) return false;
    headers.set(name, value);
  }
  // Re-sign only the headers named in the fixture request. Range can be unsigned.
  url.searchParams.delete('X-Amz-Signature');
  const signer = new AwsV4Signer({
    url, method: request.method, headers, datetime, service: 's3', region: 'test',
    accessKeyId: env.MOCK_ACCESS_ID, secretAccessKey: env.MOCK_SECRET_KEY,
    signQuery: query, allHeaders: true
  });
  return signer.signedHeaders === signedHeaders && await signer.signature() === signature;
}

export class Fixture extends DurableObject {
  failOnce(operation) {
    return this.ctx.storage.transactionSync(() => {
      const { sql } = this.ctx.storage;
      sql.exec('CREATE TABLE IF NOT EXISTS failures (operation TEXT PRIMARY KEY)');
      return sql.exec('INSERT OR IGNORE INTO failures VALUES (?) RETURNING operation', operation).toArray().length === 1;
    });
  }

  // The local proof holds one part upload so it can look at a save that has not committed.
  hold() {
    this.gate = { armed: true, arrived: Promise.withResolvers(), released: Promise.withResolvers() };
  }

  async pass() {
    if (!this.gate?.armed) return;
    this.gate.armed = false;
    this.gate.arrived.resolve();
    await this.gate.released.promise;
  }

  arrival() {
    return this.gate.arrived.promise;
  }

  release() {
    this.gate.released.resolve();
  }

  async fetch(request) {
    const query = new URL(request.url).searchParams;
    if (request.method === 'POST' && query.has('uploads')) {
      const upload = { id: crypto.randomUUID(), parts: [] };
      await this.ctx.storage.put('upload', upload);
      return xml(200, `<InitiateMultipartUploadResult><UploadId>${upload.id}</UploadId></InitiateMultipartUploadResult>`);
    }
    const id = query.get('uploadId');
    if (id !== null) {
      const upload = await this.ctx.storage.get('upload');
      if (!upload || id !== upload.id) return s3error(404, 'NoSuchUpload');
      if (request.method === 'PUT') {
        const part = Number(query.get('partNumber'));
        const bytes = new Uint8Array(await request.arrayBuffer());
        const profile = this.env.FIXTURE_PROFILE;
        const keepsBytes = profile === 'stored';
        const variable = profile === 'baseline' || profile === 'reliability' || keepsBytes;
        const byte = profile === 'reliability' ? (part === 1 ? bytes[0] : part) : 97;
        const fixture = variable && Number.isInteger(part) && part >= 1 && part <= 52 &&
          bytes.length > 0 && bytes.length <= FIRST_PART_BYTES
          ? { size: bytes.length, byte, etag: `part-${part}` }
          : variable ? undefined : PARTS[part - 1];
        if (!fixture || bytes.length !== fixture.size || (keepsBytes ? bytes.length > STORED_LIMIT
          : !bytes.every((byte) => byte === fixture.byte))) {
          return s3error(400, 'InvalidPart');
        }
        if (keepsBytes) await this.ctx.storage.put('part:' + part, bytes);
        upload.parts[part - 1] = fixture;
        await this.ctx.storage.put('upload', upload);
        return new Response(null, { headers: { etag: fixture.etag } });
      }
      if (request.method === 'DELETE') {
        await this.ctx.storage.delete('upload');
        return new Response(null, { status: 204 });
      }
      const manifest = await request.text();
      const stored = this.env.FIXTURE_PROFILE === 'stored';
      const parts = this.env.FIXTURE_PROFILE === 'baseline' || this.env.FIXTURE_PROFILE === 'reliability' || stored
        ? upload.parts : PARTS;
      if (!parts.length || parts.includes(undefined)) return s3error(400, 'InvalidPart');
      const expected = '<CompleteMultipartUpload>' + parts.map(({ etag }, index) =>
        `<Part><PartNumber>${index + 1}</PartNumber><ETag>${etag}</ETag></Part>`
      ).join('') + '</CompleteMultipartUpload>';
      if (request.method !== 'POST' || manifest !== expected || !parts.every(({ etag }, i) => etag === upload.parts[i]?.etag)) {
        return s3error(400, 'InvalidPart');
      }
      await this.ctx.storage.put('object', parts);
      if (stored) {
        const chunks = await Promise.all(parts.map((_, index) => this.ctx.storage.get('part:' + (index + 1))));
        const blob = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
        chunks.reduce((offset, chunk) => (blob.set(chunk, offset), offset + chunk.length), 0);
        await this.ctx.storage.put('blob', blob);
        await this.ctx.storage.delete(parts.map((_, index) => 'part:' + (index + 1)));
      }
      await this.ctx.storage.delete('upload');
      // Commit on S3 and then simulate the loss of its success response.
      return s3error(503, 'ServiceUnavailable');
    }
    if (request.method === 'PUT' && request.headers.get('x-amz-content-sha256') ===
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855') {
      if ((await request.arrayBuffer()).byteLength !== 0) return s3error(400, 'XAmzContentSHA256Mismatch');
      await this.ctx.storage.put('object', []);
      return new Response(null);
    }
    if (request.method === 'DELETE') {
      await this.ctx.storage.delete(['object', 'blob']);
      return new Response(null, { status: 204 });
    }
    const parts = await this.ctx.storage.get('object');
    if (!parts) return s3error(404, 'NoSuchKey');
    const blob = await this.ctx.storage.get('blob');
    if (blob && (request.method === 'GET' || request.method === 'HEAD')) {
      const headers = { 'content-type': 'application/octet-stream', 'content-length': String(blob.length) };
      if (request.method === 'HEAD') return new Response(null, { headers });
      const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') ?? '');
      if (!range || (range[1] === '' && range[2] === '')) return new Response(blob, { headers });
      const start = range[1] === '' ? Math.max(0, blob.length - Number(range[2])) : Number(range[1]);
      const end = range[1] === '' || range[2] === '' ? blob.length : Math.min(blob.length, Number(range[2]) + 1);
      if (start >= end || start >= blob.length) return s3error(416, 'InvalidRange');
      return new Response(blob.subarray(start, end), {
        status: 206,
        headers: { ...headers, 'content-range': `bytes ${start}-${end - 1}/${blob.length}`, 'content-length': String(end - start) }
      });
    }
    const size = parts.reduce((total, part) => total + part.size, 0);
    const headers = { 'content-type': 'application/octet-stream', 'content-length': String(size) };
    if (request.method === 'HEAD') return new Response(null, { headers });
    if (request.method === 'GET') {
      const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get('range') ?? '');
      const start = range ? Number(range[1]) : 0;
      const end = range ? Number(range[2]) + 1 : size;
      if (range && (start >= end || end > size)) return s3error(416, 'InvalidRange');
      if (range) {
        headers['content-range'] = `bytes ${start}-${end - 1}/${size}`;
        headers['content-length'] = String(end - start);
      }
      // FixedLengthStream supplies the same content-length behavior as S3.
      const { readable, writable } = new FixedLengthStream(end - start);
      const writer = writable.getWriter();
      this.ctx.waitUntil((async () => {
        let offset = 0;
        for (const { size: partSize, byte } of parts) {
          const length = Math.min(end, offset + partSize) - Math.max(start, offset);
          if (length > 0) await writer.write(new Uint8Array(length).fill(byte));
          offset += partSize;
        }
        await writer.close();
      })());
      return new Response(readable, { status: range ? 206 : 200, headers });
    }
    return s3error(405, 'MethodNotAllowed');
  }
}

export default {
  async fetch(request, env) {
    const { pathname, searchParams } = new URL(request.url);
    if (pathname === '/abuse-alert' && env.MOCK_ABUSE_NOTIFY_KEY &&
        request.headers.get('authorization') === 'Bearer ' + env.MOCK_ABUSE_NOTIFY_KEY && request.method === 'POST') {
      const { event, requestId, ...rest } = await request.json();
      const valid = event === 'drive_abuse_report' && /^[a-f0-9-]{36}$/.test(requestId) &&
        request.headers.get('idempotency-key') === requestId && Object.keys(rest).length === 0;
      return new Response(null, { status: valid ? 204 : 400 });
    }
    if (env.MOCK_GATE === 'true' && /^\/gate\/(hold|arrival|release)$/.test(pathname)) {
      await env.FIXTURES.getByName('gate')[pathname.slice(6)]();
      return new Response(null, { status: 204 });
    }
    const prefix = '/drive-fixtures/lanes/' + (env.MOCK_LANE ?? 'drivetransfers') + '/';
    const key = pathname.slice(prefix.length);
    if (!pathname.startsWith(prefix) || !/^[a-f0-9-]{36}$/.test(key)) return s3error(404, 'NoSuchKey');
    if (!await signedNoStore(request, env)) return s3error(403, 'AccessDenied');
    if (env.MOCK_BETA_FAILURES === 'true') {
      const failures = env.FIXTURES.getByName('failure-fixtures');
      if (request.method === 'POST' && searchParams.has('uploads') && await failures.failOnce('start')) {
        return s3error(503, 'ServiceUnavailable');
      }
      if (request.method === 'DELETE' && searchParams.has('uploadId') && await failures.failOnce('abort')) {
        return s3error(503, 'ServiceUnavailable');
      }
    }
    if (env.MOCK_GATE === 'true' && request.method === 'PUT' && searchParams.has('uploadId')) {
      await env.FIXTURES.getByName('gate').pass();
    }
    return env.FIXTURES.getByName(key).fetch(request);
  }
};
