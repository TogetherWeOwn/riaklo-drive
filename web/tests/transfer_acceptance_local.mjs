import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { unstable_splitSqlQuery } from 'wrangler';
import { s3Fixture } from './mock-s3/transfer-acceptance.mjs';
import { checkReadBudgets, checkSearchBudget, measureReads, measureSearch } from './read_latency.mjs';
import { proveTransfers } from './transfer_acceptance.mjs';
import { proveDuplicateCopies } from './duplicate_copies.mjs';

const compatibilityDate = '2026-12-04';
const webBundle = '.svelte-kit/transfer-worker';
const keys = { PREVIEW_KEY: randomUUID(), PREVIEW_SECOND_KEY: randomUUID() };
const access = randomUUID();
const secret = randomUUID();
const readLatency = process.argv.includes('--read-latency');
const betaCatalog = readLatency ? await readFile('tests/fixtures/beta-catalog.json', 'utf8') : undefined;

const fake = s3Fixture(access, secret);
let runtime;
try {
  runtime = new Miniflare(convertV4MiniflareOptions({
    host: '127.0.0.1', port: 0,
    workers: [
      {
        name: 'web', compatibilityDate, modulesRoot: webBundle,
        modules: [
          { type: 'ESModule', path: webBundle + '/worker.js' },
          ...(await readdir(webBundle)).filter((name) => name.endsWith('.html'))
            .map((name) => ({ type: 'Text', path: webBundle + '/' + name }))
        ],
        bindings: {
          ...keys, PREVIEW_HOST: '127.0.0.1', PREVIEW_MODE: 'library',
          DRIVE_LIFECYCLE_ENABLED: 'true', DRIVE_EXPORT_KEY: randomUUID() + randomUUID(),
          CF_WEB_ANALYTICS_TOKEN: '0'.repeat(32), DRIVE_SEARCH_ENABLED: 'true',
          ...(readLatency && { BETA_LIMITS_ENABLED: 'true', BETA_INVITE_CAP: '20', BETA_MAX_FILE_BYTES: '250000000' })
        },
        serviceBindings: { DRIVE_STORAGE: 'api', ASSETS: () => new Response(null, { status: 404 }) },
        outboundService: fake.outboundService,
        d1Databases: ['DRIVE_LIBRARY'],
        ratelimits: { SIGNIN_RATE_LIMIT: { namespace_id: '21203', simple: { limit: readLatency ? 200 : 20, period: 60 } } },
        durableObjects: {
          PREVIEW_WORKSPACES: { className: 'PreviewWorkspace', useSQLite: true },
          DRIVE_UPLOADS: { className: 'TransferUpload', useSQLite: true }
        }
      },
      {
        name: 'api', compatibilityDate, modulesRoot: '../workers/api/build',
        modules: [
          { type: 'ESModule', path: '../workers/api/build/index.js' },
          { type: 'CompiledWasm', path: '../workers/api/build/index_bg.wasm' }
        ],
        bindings: {
          KOFRA_TENANT_ENABLED: 'true', KOFRA_ENDPOINT: fake.endpoint, KOFRA_REGION: 'test',
          KOFRA_BUCKET: 'drive-fixtures', KOFRA_S3_PREFIX: 'lanes/drivebetareplay',
          KOFRA_ACCESS_KEY_ID: access, KOFRA_SECRET_ACCESS_KEY: secret,
          ...(betaCatalog && { BETA_LIMITS_ENABLED: 'true', BETA_BILLING_CATALOG: betaCatalog })
        },
        outboundService: fake.outboundService
      }
    ]
  }));
  const db = await runtime.getD1Database('DRIVE_LIBRARY', 'web');
  for (const migration of (await readdir('migrations')).filter((name) => name.endsWith('.sql')).sort()) {
    const statements = unstable_splitSqlQuery(await readFile(`migrations/${migration}`, 'utf8'));
    await db.batch(statements.map((statement) => db.prepare(statement)));
  }
  const worker = await runtime.getWorker('web');
  const { origin } = await runtime.ready;
  if (process.argv.includes('--duplicates')) {
    // Use --baseline with a Worker bundle built before content reuse.
    await proveDuplicateCopies(origin, keys, db, worker, fake, process.argv.includes('--baseline'));
  } else if (readLatency) {
    for (const fixture of ['library', 'library-scale-local']) {
      const statements = unstable_splitSqlQuery(await readFile(`tests/fixtures/${fixture}.sql`, 'utf8'));
      await db.batch(statements.map((statement) => db.prepare(statement)));
    }
    const report = await measureReads(origin, keys.PREVIEW_KEY, { sampleCount: 40, itemCount: 1000 });
    console.log(JSON.stringify(report, null, 2));
    checkReadBudgets(report);
    const search = await measureSearch(origin, keys.PREVIEW_KEY, { sessions: 40, repeats: 5, itemCount: 1000 });
    console.log(JSON.stringify(search, null, 2));
    checkSearchBudget(search);
    assert.equal(fake.inventory().objects, 1, 'Expected one verified S3 fixture');
  } else {
    const report = await proveTransfers(origin, keys, {
      ...fake,
      async sweep(id, size) {
        const row = db.prepare('SELECT pending_size FROM drive_entries WHERE id = ?').bind(id);
        assert.equal(await row.first('pending_size'), size, 'Reservation disappeared before S3 cleanup');
        // Resume a retention sweep that had already claimed this abandoned entry.
        await db.prepare('UPDATE drive_entries SET purge_attempt_at = ? WHERE id = ?').bind(Date.now(), id).run();
        const scheduled = await worker.scheduled({ scheduledTime: Date.now() });
        assert.equal(scheduled.outcome, 'ok', 'Retention sweep failed');
        assert.equal(await row.first(), null, 'Retention sweep left an upload reservation');
      },
      async checkUsage(files, bytes) {
        const totals = await db.prepare(`
          SELECT count(*) AS files, sum(size) AS bytes, count(pending_size) AS pending,
            coalesce(sum(pending_size), 0) AS reserved,
            (SELECT sum(bytes) FROM drive_usage) AS metered FROM drive_entries
        `).first();
        assert.deepEqual(totals, { files, bytes, pending: 0, reserved: 0, metered: bytes });
      }
    });
    console.log(JSON.stringify(report, null, 2));
  }
} finally {
  await runtime?.dispose();
}
