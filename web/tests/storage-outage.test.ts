import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { problems } from '../src/lib/drive.ts';
import { Library } from '../src/lib/server/library.ts';
import { serveLibraryFile, type LibrarySession } from '../src/lib/server/library-file.ts';
import { Storage } from '../src/lib/server/storage.ts';

const memberA = '4fb28b99-fb58-4396-8ca6-cc8450dee650';
const schema = [
  '0001_library', '0002_transfers', '0003_lifecycle', '0004_activation',
  '0005_abuse', '0007_beta_enrollment', '0012_content_reuse'
].map((migration) => readFileSync(new URL(`../migrations/${migration}.sql`, import.meta.url), 'utf8')).join('\n');

const sampleRow = { objectKey: '00000000-0000-4000-8000-000000000001', name: 'Synthetic.bin', size: 10 };

function setupLibrary(t: TestContext) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  sqlite.exec(schema);
  const db = {
    prepare(sql: string) {
      return {
        bind(...args: Parameters<ReturnType<DatabaseSync['prepare']>['all']>) {
          return {
            all() {
              return { results: sqlite.prepare(sql).all(...args), meta: sqlite.prepare('SELECT changes() AS changes').get() };
            },
            run() { return { meta: sqlite.prepare(sql).run(...args) }; }
          };
        }
      };
    },
    async batch(statements: { all(): unknown }[]) {
      return statements.map((statement) => statement.all());
    }
  } as unknown as D1Database;
  return new Library(db, memberA);
}

function downloadEvent(service: Fetcher, id: string, signals?: AnalyticsEngineDataset) {
  const path = `/api/download/${id}`;
  return {
    request: new Request('https://drive.test' + path),
    locals: { requestId: crypto.randomUUID(), env: { DRIVE_STORAGE: service, DRIVE_SIGNALS: signals } },
    url: new URL('https://drive.test' + path)
  } as unknown as Parameters<typeof serveLibraryFile>[0];
}

async function httpFailure(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (failure) {
    return failure as { status: number; body: { message: string; requestId: string } };
  }
  assert.fail('Expected an HTTP error response');
}

function fetcherOf(handler: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> | Response) {
  return { fetch: handler } as unknown as Fetcher;
}

test('Storage.download returns downloadUnavailable when signing or object fetch fails', async (t) => {
  const signing503 = fetcherOf(() => new Response(null, { status: 503 }));
  assert.deepEqual(await new Storage(signing503).download(sampleRow), { ok: false, problem: 'downloadUnavailable' });

  const signingRejects = fetcherOf(() => Promise.reject(new TypeError('Storage service unreachable')));
  assert.deepEqual(await new Storage(signingRejects).download(sampleRow), { ok: false, problem: 'downloadUnavailable' });

  const signedUrl = fetcherOf(() => Response.json('https://objects.invalid/sample'));
  t.mock.method(globalThis, 'fetch', () => Promise.reject(new TypeError('Object fetch lost')));
  assert.deepEqual(await new Storage(signedUrl).download(sampleRow), { ok: false, problem: 'downloadUnavailable' });
});

test('Storage.download cancels mismatched or non-2xx object responses and returns downloadUnavailable', async (t) => {
  const signedUrl = fetcherOf(() => Response.json('https://objects.invalid/sample'));
  let cancelled = 0;
  const body = () => new ReadableStream<Uint8Array>({
    cancel() { cancelled++; }
  });

  const responses: { response: () => Response; range?: { start: number; end: number } }[] = [
    { response: () => new Response(body(), { status: 503 }) },
    { response: () => new Response(body(), { status: 200, headers: { 'content-length': '9' } }) },
    {
      response: () => new Response(body(), {
        status: 206,
        headers: { 'content-length': '4', 'content-range': 'bytes 0-3/9' }
      }),
      range: { start: 0, end: 3 }
    }
  ];

  let index = 0;
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(responses[index++].response()));

  for (const entry of responses) {
    assert.deepEqual(await new Storage(signedUrl).download(sampleRow, entry.range), {
      ok: false,
      problem: 'downloadUnavailable'
    });
  }
  assert.equal(cancelled, responses.length);
});

test('serveLibraryFile returns the named 503 with request ID and error signal during storage outages', async (t) => {
  const library = setupLibrary(t);
  const id = crypto.randomUUID();
  const key = crypto.randomUUID();
  assert.ok((await library.reserve({ id, parent: null, name: 'Outage.bin', size: 12 }, key)).ok);
  assert.ok((await library.publish(id)).ok);
  const session = { mode: 'library', files: library, uploads: {} } as unknown as LibrarySession;
  const points: AnalyticsEngineDataPoint[] = [];
  const signals: AnalyticsEngineDataset = {
    writeDataPoint(point) {
      if (point) points.push(point);
    }
  };

  const signingEvent = downloadEvent(fetcherOf(() => new Response(null, { status: 503 })), id, signals);
  const signingError = await httpFailure(serveLibraryFile(signingEvent, session, id, Date.now(), false));
  assert.equal(signingError.status, 503);
  assert.equal(signingError.body.message, problems.downloadUnavailable[1]);
  assert.notEqual(signingError.body.message, problems.unavailable[1]);
  assert.equal(signingError.body.requestId, signingEvent.locals.requestId);

  t.mock.method(globalThis, 'fetch', () => Promise.reject(new TypeError('Object fetch aborted')));
  const fetchEvent = downloadEvent(fetcherOf(() => Response.json(`https://objects.invalid/${key}`)), id, signals);
  const fetchError = await httpFailure(serveLibraryFile(fetchEvent, session, id, Date.now(), false));
  assert.equal(fetchError.status, 503);
  assert.equal(fetchError.body.message, problems.downloadUnavailable[1]);
  assert.equal(fetchError.body.requestId, fetchEvent.locals.requestId);

  assert.deepEqual(points.map((point) => point.blobs), [['file', 'error'], ['file', 'error']]);
});

test('Storage.evaluationLimit rejects outages and invalid values without caching failures', async () => {
  const outcomes: (() => Promise<Response> | Response)[] = [
    () => new Response(null, { status: 503 }),
    () => Promise.reject(new TypeError('Allowance service unreachable')),
    () => Response.json(0),
    () => Response.json(-5),
    () => Response.json(1.5),
    () => Response.json('5000'),
    () => Response.json(5_000_000_000)
  ];
  let calls = 0;
  const service = fetcherOf(() => outcomes[calls++]());
  const storage = new Storage(service);

  for (let i = 0; i < outcomes.length - 1; i++) {
    await assert.rejects(storage.evaluationLimit());
  }
  assert.equal(await storage.evaluationLimit(), 5_000_000_000);
  assert.equal(calls, outcomes.length);
  assert.equal(await storage.evaluationLimit(), 5_000_000_000);
  assert.equal(calls, outcomes.length);
});
