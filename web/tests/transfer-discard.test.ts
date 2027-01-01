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
  let now = 0;
  Date.now = () => now;
  const faults = [];
  let retryScheduled = false;
  let markedBeforeSave = false;
  let delivered = false;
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
          if (name === 'put') return async (key, value) => {
            if (key === 'upload' && fails('DO upload PUT')) {
              markedBeforeSave = await state.get('discarded') === now;
              throw new Error('Fixture upload save outage');
            }
            return call('DO ' + key + ' PUT', () => state.put(key, value));
          };
          if (name === 'setAlarm') return when => {
            retryScheduled = true;
            return state.setAlarm(when);
          };
          return target[name].bind(target);
        }
      });
      this.ctx = { storage: faultable };
    }
    async deliver() {
      // Only accelerate an alarm actually scheduled by the upload. Let workerd dispatch it.
      const due = await this.ctx.storage.getAlarm();
      if (due !== now) throw new Error('Expected alarm at ' + now + ', got ' + due);
      await this.ctx.storage.setAlarm(clock());
    }
    async alarm() {
      await super.alarm();
      delivered = true;
    }
  }
  export default { async fetch(request, env) {
    const { id, method, args, fail, skip } = await request.json();
    if (method === 'put') args[2] = new Uint8Array(args[2]).buffer;
    now ||= clock();
    now += skip;
    faults.splice(0, faults.length, ...fail);
    retryScheduled = false;
    markedBeforeSave = false;
    delivered = false;
    const result = await env.UPLOADS.getByName(id)[method](...args);
    if (method === 'deliver') {
      const until = clock() + 5000;
      while (!delivered && clock() < until) await scheduler.wait(5);
      if (!delivered) throw new Error('Alarm did not run');
    }
    return Response.json({ result: result ?? null, unused: faults, retryScheduled, markedBeforeSave });
  } };
`;

const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;
const accountId = '4fb28b99-fb58-4396-8ca6-cc8450dee650';
const done = { ok: true, value: null };
const unavailable = { ok: false, problem: 'unavailable' };
const expired = { ok: false, problem: 'expired' };

test('a discarded upload stays discarded for a day, whatever failed before or during the discard', async (t) => {
  const local = new Miniflare(convertV4MiniflareOptions({
    name: 'fixture',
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
      const { result, unused, retryScheduled, markedBeforeSave } = await response.json() as {
        result: { ok: boolean; problem?: string }; unused: string[]; retryScheduled: boolean; markedBeforeSave: boolean
      };
      assert.deepEqual(unused, [], 'Every planned failure must happen');
      if (fail.includes('DO upload PUT')) {
        assert.equal(markedBeforeSave, true, 'The new cancellation timestamp precedes the failed save');
      }
      if (fail.some((name) => name.startsWith('DO '))) {
        assert.equal(retryScheduled, true, 'Storage failure schedules a retry');
      }
      return result;
    }
    return {
      start: (...fail: string[]) => call('begin', [accountId, { id, parent: null, name: id + '.bin', size: 1 }], fail),
      putPart: () => call('put', [owner, 1, [0]]),
      complete: () => call('complete', [owner]),
      discard: (...fail: string[]) => call('abort', [owner], fail),
      evict: () => local.unsafeEvictDurableObject('fixture', 'Upload', { name: id }),
      alarm: (skip = MINUTE, ...fail: string[]) => call('deliver', [], fail, skip),
      async assertReleased() {
        assert.equal(await db.prepare('SELECT id FROM drive_entries WHERE account_id = ? AND id = ?')
          .bind(accountId, id).first(), null);
      },
      // A late client repeats the whole upload with the same ID.
      async retry(skip = 0) {
        const begun = await call('begin', [accountId, { id, parent: null, name: id + '.bin', size: 1 }], [], skip);
        if (!begun.ok) return begun;
        assert.deepEqual(await call('put', [owner, 1, [0]]), done);
        return call('complete', [owner]);
      }
    };
  }

  const cases: Record<string, (file: ReturnType<typeof upload>) => Promise<void>> = {
    async 'expiry finished before discard could read the file'(file) {
      assert.equal((await file.start()).ok, true);
      await file.alarm(24 * HOUR);
      await file.assertReleased();
      await file.evict();
      assert.deepEqual(await file.discard('D1 SELECT'), unavailable);
    },
    async 'a second discard could not read the file just before the old marker expired'(file) {
      assert.equal((await file.start()).ok, true);
      assert.deepEqual(await file.discard(), done);
      assert.deepEqual(await file.retry(24 * HOUR - MINUTE), expired);
      assert.deepEqual(await file.discard('D1 SELECT'), unavailable);
    },
    async 'a second discard could not save over the earlier cancellation time'(file) {
      assert.equal((await file.start()).ok, true);
      assert.deepEqual(await file.discard('S3 DELETE'), unavailable);
      // The cleanup alarm is late. Its retry must not restore the older deadline.
      assert.deepEqual(await file.retry(24 * HOUR - MINUTE), expired);
      assert.deepEqual(await file.discard('DO upload PUT'), unavailable);
    },
    async 'discard could not save after a failed start lost its release reply'(file) {
      assert.deepEqual(await file.start('S3 POST', 'lost D1 DELETE'), unavailable);
      await file.assertReleased();
      await file.evict();
      assert.deepEqual(await file.discard('DO upload PUT'), unavailable);
    },
    async 'cleanup ran after a failed start lost its release reply'(file) {
      assert.deepEqual(await file.start('S3 POST', 'lost D1 DELETE'), unavailable);
      await file.alarm();
      await file.assertReleased();
      await file.evict();
      assert.deepEqual(await file.discard('D1 SELECT'), unavailable);
    },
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
    async 'the failed start already released its reservation and discard could not read the file'(file) {
      assert.deepEqual(await file.start('S3 POST'), unavailable);
      await file.assertReleased();
      await file.evict();
      assert.deepEqual(await file.discard('D1 SELECT'), unavailable);
    },
    async 'the alarm released the failed start before discard could read the file'(file) {
      assert.deepEqual(await file.start('S3 POST', 'D1 DELETE'), unavailable);
      await file.alarm();
      await file.assertReleased();
      await file.evict();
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
    },
    async 'a released start could not write the discard marker'(file) {
      assert.deepEqual(await file.start('S3 POST'), unavailable);
      await file.assertReleased();
      await file.evict();
      assert.deepEqual(await file.discard('DO discarded PUT'), unavailable);
    },
    async 'expiry finished and discard could not write the discard marker'(file) {
      assert.equal((await file.start()).ok, true);
      await file.alarm(24 * HOUR);
      await file.assertReleased();
      await file.evict();
      assert.deepEqual(await file.discard('DO discarded PUT'), unavailable);
    },
    async 'a second discard could not write the renewed marker just before the old marker expired'(file) {
      assert.equal((await file.start()).ok, true);
      assert.deepEqual(await file.discard(), done);
      assert.deepEqual(await file.retry(24 * HOUR - MINUTE), expired);
      assert.deepEqual(await file.discard('DO discarded PUT'), unavailable);
    }
  };
  for (const fault of ['S3 DELETE', 'lost D1 DELETE']) {
    cases['discard could not save after expiry failed at ' + fault] = async (file) => {
      assert.equal((await file.start()).ok, true);
      await file.alarm(24 * HOUR, fault);
      await file.evict();
      assert.deepEqual(await file.discard('DO upload PUT'), unavailable);
    };
  }
  for (const verb of ['GET', 'PUT']) {
    cases['expiry lost its DELETE reply and the discard marker ' + verb + ' failed'] = async (file) => {
      assert.equal((await file.start()).ok, true);
      await file.alarm(24 * HOUR, 'lost D1 DELETE');
      await file.assertReleased();
      await file.evict();
      assert.deepEqual(await file.discard('DO discarded ' + verb), unavailable);
    };
  }
  for (const [name, discard] of Object.entries(cases)) {
    await t.test(name, async () => {
      const file = upload();
      await discard(file);
      await file.evict();
      assert.deepEqual(await file.retry(), expired, 'A retry right after the discard');
      await file.evict();
      await file.alarm();
      assert.deepEqual(await file.retry(), expired, 'A retry after the cleanup alarm');
      await file.assertReleased();
      assert.deepEqual(await file.retry(23 * HOUR - MINUTE), expired, 'A retry 23 hours later');
      assert.deepEqual(await file.retry(HOUR - 1), expired, 'A retry just before the new deadline');
      await file.assertReleased();
      // The record is not kept for longer than it is needed.
      await file.alarm(1);
      assert.equal((await file.retry()).ok, true);
    });
  }

  await t.test('repeated discard after expiry succeeds and only the member renews the deadline', async () => {
    const file = upload();
    assert.equal((await file.start()).ok, true);
    await file.alarm(24 * HOUR);
    assert.deepEqual(await file.discard(), done);
    assert.deepEqual(await file.retry(23 * HOUR), expired);
    assert.deepEqual(await file.discard(), done);
    await file.alarm(HOUR);
    assert.deepEqual(await file.retry(), expired);
    await file.alarm(23 * HOUR);
    assert.equal((await file.retry()).ok, true);
  });

  await t.test('a failed start that nobody discarded can start again', async () => {
    const file = upload();
    assert.deepEqual(await file.start('S3 POST', 'D1 DELETE'), unavailable);
    await file.alarm();
    assert.equal((await file.retry()).ok, true);
  });

  await t.test('a released start can retry without a discard', async () => {
    const file = upload();
    assert.deepEqual(await file.start('S3 POST'), unavailable);
    await file.assertReleased();
    await file.evict();
    assert.equal((await file.retry()).ok, true);
    assert.deepEqual(await file.discard(), { ok: false, problem: 'missing' });
  });

  await t.test('a released start is forgotten after a day', async () => {
    const file = upload();
    assert.deepEqual(await file.start('S3 POST'), unavailable);
    await file.alarm();
    await file.alarm(24 * HOUR - MINUTE);
    assert.deepEqual(await file.discard(), { ok: false, problem: 'missing' });
    assert.equal((await file.retry()).ok, true);
  });

  await t.test('a discard only blocks the matching upload, even during a read failure', async () => {
    const file = upload();
    assert.equal((await file.start()).ok, true);
    assert.deepEqual(await file.discard(), done);
    const other = upload();
    assert.deepEqual(await other.discard('D1 SELECT'), unavailable);
    await other.alarm();
    assert.equal((await other.retry()).ok, true);
    assert.deepEqual(await file.retry(), expired);
  });

  await t.test('an existing ticket cannot upload a part or complete after discard persisted the marker', async () => {
    const beforePart = upload();
    assert.equal((await beforePart.start()).ok, true);
    assert.deepEqual(await beforePart.discard('DO upload PUT'), unavailable);
    await beforePart.evict();
    assert.deepEqual(await beforePart.putPart(), expired);
    assert.deepEqual(await beforePart.complete(), expired);
    await beforePart.alarm();
    await beforePart.assertReleased();

    const beforeComplete = upload();
    assert.equal((await beforeComplete.start()).ok, true);
    assert.deepEqual(await beforeComplete.putPart(), done);
    assert.deepEqual(await beforeComplete.discard('DO upload PUT'), unavailable);
    await beforeComplete.evict();
    assert.deepEqual(await beforeComplete.complete(), expired);
    await beforeComplete.alarm();
    await beforeComplete.assertReleased();
  });
});
