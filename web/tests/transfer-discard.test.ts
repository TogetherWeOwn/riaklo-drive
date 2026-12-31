import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { unstable_splitSqlQuery } from 'wrangler';

const root = new URL('../src/lib/', import.meta.url);
const sources = [
  'drive', 'part-digest', 'transfer-limits', 'server/entry-input', 'server/search', 'server/signals',
  'server/library', 'server/storage', 'server/transfer-upload'
].map((name) => new URL(name + '.ts', root));

// The real upload Durable Object on the real D1, with a clock the test can move and calls the test can fail.
// `fail` takes the first word of a statement or a storage method. "lost DELETE" commits, then loses the reply.
const fixture = `
  import { TransferUpload } from './server/transfer-upload.ts';
  const clock = Date.now;
  let skipped = 0;
  Date.now = () => clock() + skipped;
  const faults = [];
  let retryScheduled = false;
  const fails = (name) => {
    const at = faults.indexOf(name);
    return at >= 0 && !!faults.splice(at, 1);
  };
  async function call(name, operation) {
    if (fails(name)) throw new Error('Fixture outage');
    const result = await operation();
    if (fails('lost ' + name)) throw new Error('Fixture lost reply');
    return result;
  }
  const database = (db) => ({
    prepare(sql) {
      const verb = 'D1 ' + sql.trim().split(/\\s/)[0];
      return { bind(...values) {
        const statement = db.prepare(sql).bind(...values);
        return { statement, all: () => call(verb, () => statement.all()), run: () => call(verb, () => statement.run()) };
      } };
    },
    batch: (list) => db.batch(list.map(({ statement }) => statement))
  });
  const storage = { fetch: async (url, { method }) => fails('S3 ' + method)
    ? new Response(null, { status: 503 }) : Response.json('synthetic') };
  export class Upload extends TransferUpload {
    constructor(ctx, env) {
      super(ctx, { DRIVE_LIBRARY: database(env.DRIVE_LIBRARY), DRIVE_STORAGE: storage });
      const state = ctx.storage;
      const faultable = new Proxy(state, {
        get(target, name) {
          if (name === 'get') return key => key === 'discarded'
            ? call('DO discarded GET', () => state.get(key)) : state.get(key);
          if (name === 'setAlarm') return when => {
            retryScheduled = true;
            return state.setAlarm(when);
          };
          return target[name].bind(target);
        }
      });
      this.ctx = { storage: faultable };
    }
    runAlarm() { return this.alarm(); }
  }
  export default { async fetch(request, env) {
    const { id, method, args, fail, skip } = await request.json();
    if (method === 'put') args[2] = new Uint8Array(args[2]).buffer;
    skipped += skip;
    faults.splice(0, faults.length, ...fail);
    retryScheduled = false;
    const result = await env.UPLOADS.getByName(id)[method](...args);
    return Response.json({ result: result ?? null, unused: faults, retryScheduled });
  } };
`;

const HOUR = 60 * 60 * 1000;
const accountId = '4fb28b99-fb58-4396-8ca6-cc8450dee650';
const done = { ok: true, value: null };
const unavailable = { ok: false, problem: 'unavailable' };
const expired = { ok: false, problem: 'expired' };

test('a discarded upload stays discarded for a day, whatever failed before or during the discard', async (t) => {
  const local = new Miniflare(convertV4MiniflareOptions({
    compatibilityDate: '2026-12-04',
    modulesRoot: fileURLToPath(root),
    modules: [
      { type: 'ESModule', path: fileURLToPath(new URL('fixture.js', root)), contents: fixture },
      ...sources.map((url) => ({
        type: 'ESModule' as const, path: fileURLToPath(url), contents: stripTypeScriptTypes(readFileSync(url, 'utf8'))
      }))
    ],
    d1Databases: ['DRIVE_LIBRARY'],
    durableObjects: { UPLOADS: { className: 'Upload', useSQLite: true } }
  }));
  t.after(() => local.dispose());
  const db = await local.getD1Database('DRIVE_LIBRARY') as unknown as D1Database;
  const migrations = new URL('../migrations/', import.meta.url);
  for (const migration of readdirSync(migrations).filter((name) => name.endsWith('.sql')).sort()) {
    const statements = unstable_splitSqlQuery(readFileSync(new URL(migration, migrations), 'utf8'));
    await db.batch(statements.map((sql) => db.prepare(sql)));
  }

  function upload() {
    const id = crypto.randomUUID();
    const owner = { accountId, id };
    async function call(method: string, args: unknown[], fail: string[] = [], skip = 0) {
      const response = await local.dispatchFetch('http://fixture.invalid/', {
        method: 'POST', body: JSON.stringify({ id, method, args, fail, skip })
      });
      if (response.status !== 200) assert.fail(await response.text());
      const { result, unused, retryScheduled } = await response.json() as {
        result: { ok: boolean; problem?: string }; unused: string[]; retryScheduled: boolean
      };
      assert.deepEqual(unused, [], 'Every planned failure must happen');
      if (fail.includes('DO discarded GET')) assert.equal(retryScheduled, true, 'Marker failure schedules a retry');
      return result;
    }
    return {
      start: (...fail: string[]) => call('begin', [accountId, { id, parent: null, name: id + '.bin', size: 1 }], fail),
      discard: (...fail: string[]) => call('abort', [owner], fail),
      alarm: (skip = 0, ...fail: string[]) => call('runAlarm', [], fail, skip),
      // A late client repeats the whole upload with the same ID.
      async retry(skip = 0) {
        const begun = await call('begin', [accountId, { id, parent: null, name: id + '.bin', size: 1 }], [], skip);
        if (!begun.ok) return begun;
        await call('put', [owner, 1, [0]]);
        return call('complete', [owner]);
      }
    };
  }

  const cases: Record<string, (file: ReturnType<typeof upload>) => Promise<void>> = {
    async 'the expiry cleanup failed first'(file) {
      assert.equal((await file.start()).ok, true);
      await file.alarm(24 * HOUR, 'S3 DELETE');
      assert.deepEqual(await file.discard(), done);
    },
    async 'the expiry cleanup lost its last reply first'(file) {
      assert.equal((await file.start()).ok, true);
      await file.alarm(24 * HOUR, 'lost D1 DELETE');
      assert.deepEqual(await file.discard(), done);
    },
    async 'expiry lost its last reply and discard could not read the file'(file) {
      assert.equal((await file.start()).ok, true);
      await file.alarm(24 * HOUR, 'lost D1 DELETE');
      assert.deepEqual(await file.discard('D1 SELECT'), unavailable);
    },
    async 'the start and its release failed first'(file) {
      assert.deepEqual(await file.start('S3 POST', 'D1 DELETE'), unavailable);
      assert.deepEqual(await file.discard(), done);
    },
    async 'the first database read of the discard failed'(file) {
      assert.equal((await file.start()).ok, true);
      assert.deepEqual(await file.discard('D1 SELECT'), unavailable);
    },
    async 'reading the discard marker failed'(file) {
      assert.equal((await file.start()).ok, true);
      assert.deepEqual(await file.discard('DO discarded GET'), unavailable);
    }
  };
  for (const [name, discard] of Object.entries(cases)) {
    await t.test(name, async () => {
      const file = upload();
      await discard(file);
      assert.deepEqual(await file.retry(), expired, 'A retry right after the discard');
      await file.alarm();
      assert.deepEqual(await file.retry(), expired, 'A retry after the cleanup alarm');
      assert.deepEqual(await file.retry(23 * HOUR), expired, 'A retry 23 hours later');
      // The record is not kept for longer than it is needed.
      await file.alarm(HOUR);
      assert.equal((await file.retry()).ok, true);
    });
  }

  await t.test('a failed start that nobody discarded can start again', async () => {
    const file = upload();
    assert.deepEqual(await file.start('S3 POST', 'D1 DELETE'), unavailable);
    await file.alarm();
    assert.equal((await file.retry()).ok, true);
  });
});
