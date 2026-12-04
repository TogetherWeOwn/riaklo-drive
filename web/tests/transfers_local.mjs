import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { unstable_splitSqlQuery } from 'wrangler';
import { proveLifecycle } from './lifecycle_local.mjs';

const compatibilityDate = '2026-12-04';
const previewKey = crypto.randomUUID();
const secondKey = crypto.randomUUID();
const access = crypto.randomUUID();
const lifecycle = process.argv.includes('--lifecycle');
const beta = process.argv.includes('--beta');
const catalog = await readFile('tests/fixtures/beta-catalog.json', 'utf8');

const api = {
  compatibilityDate,
  modulesRoot: '../workers/api/build',
  modules: [
    { type: 'ESModule', path: '../workers/api/build/index.js' },
    { type: 'CompiledWasm', path: '../workers/api/build/index_bg.wasm' }
  ]
};

const webBundle = lifecycle ? '.svelte-kit/lifecycle-worker' : '.svelte-kit/transfer-worker';
if (lifecycle || beta) {
  // Local-only entry point for invoking scheduled work and toggling a release control.
  await writeFile(webBundle + '/fixture-worker.mjs', `
    import app from './worker.js';
    export * from './worker.js';
    export default {
      fetch(request, env, ctx) {
        const url = new URL(request.url);
        if (url.searchParams.has('fixtureLifecycleOff')) env = { ...env, DRIVE_LIFECYCLE_ENABLED: 'false' };
        if (url.searchParams.has('fixtureEnrollmentPaused')) env = { ...env, DRIVE_ENROLLMENT_PAUSED: 'true' };
        if (url.pathname !== '/__scheduled') return app.fetch(request, env, ctx);
        if (url.searchParams.has('fixtureStorageUnavailable')) {
          env = { ...env, DRIVE_STORAGE: { fetch: () => new Response(null, { status: 503 }) } };
        }
        return app.scheduled({ scheduledTime: Date.now() }, env, ctx).then(
          () => new Response(null, { status: 204 }),
          (error) => new Response(error.message, { status: 500 })
        );
      }
    };
  `);
}
const runtime = new Miniflare(convertV4MiniflareOptions({
  host: '127.0.0.1',
  port: 0,
  workers: [
    {
      name: 'web', compatibilityDate,
      ...(lifecycle || beta ? {
        modulesRoot: webBundle,
        modules: ['fixture-worker.mjs', 'worker.js'].map((name) => ({ type: 'ESModule', path: webBundle + '/' + name }))
      } : { modules: true, scriptPath: webBundle + '/worker.js' }),
      bindings: {
        PREVIEW_HOST: '127.0.0.1', PREVIEW_MODE: 'library', PREVIEW_KEY: previewKey, PREVIEW_SECOND_KEY: secondKey,
        ...(lifecycle ? { DRIVE_LIFECYCLE_ENABLED: 'true', DRIVE_EXPORT_KEY: crypto.randomUUID() + crypto.randomUUID() } : {}),
        BETA_LIMITS_ENABLED: String(beta), BETA_INVITE_CAP: '1', BETA_MAX_FILE_BYTES: '250000000',
        CF_WEB_ANALYTICS_TOKEN: '00000000000000000000000000000000'
      },
      serviceBindings: { DRIVE_STORAGE: 'api', ASSETS: () => new Response(null, { status: 404 }) },
      outboundService: 'mock',
      d1Databases: ['DRIVE_LIBRARY'],
      durableObjects: { PREVIEW_WORKSPACES: { className: 'PreviewWorkspace', useSQLite: true }, DRIVE_UPLOADS: { className: 'TransferUpload', useSQLite: true } }
    },
    {
      ...api, name: 'api',
      bindings: {
        KOFRA_TENANT_ENABLED: 'true', KOFRA_ENDPOINT: 'https://fixtures.invalid', KOFRA_REGION: 'test',
        KOFRA_BUCKET: 'drive-fixtures', KOFRA_S3_PREFIX: 'lanes/drivetransfers',
        KOFRA_ACCESS_KEY_ID: access, KOFRA_SECRET_ACCESS_KEY: crypto.randomUUID(),
        BETA_LIMITS_ENABLED: String(beta), BETA_BILLING_CATALOG: catalog
      },
      outboundService: 'mock'
    },
    { ...api, name: 'disabled-api', bindings: { KOFRA_TENANT_ENABLED: 'false' } },
    {
      name: 'mock', compatibilityDate, modules: true, scriptPath: 'tests/mock-s3/worker.mjs',
      bindings: { MOCK_ACCESS_ID: access, MOCK_BETA_FAILURES: String(beta) },
      durableObjects: { FIXTURES: { className: 'Fixture', useSQLite: true } }
    }
  ]
}));

try {
  const url = await runtime.ready;
  const disabled = await runtime.getWorker('disabled-api');
  assert.equal((await disabled.fetch('https://storage.internal/health')).status, 200);
  assert.equal((await disabled.fetch('https://storage.internal/objects/' + crypto.randomUUID())).status, 404);
  const db = await runtime.getD1Database('DRIVE_LIBRARY', 'web');
  for (const migration of (await readdir('migrations')).filter((name) => name.endsWith('.sql')).sort()) {
    const statements = unstable_splitSqlQuery(await readFile(`migrations/${migration}`, 'utf8'));
    await db.batch(statements.map((statement) => db.prepare(statement)));
  }
  async function smoke(file, ...args) {
    const child = spawn('python3', [file, ...args], {
      env: { ...process.env, TRANSFER_TEST_URL: url.origin, PREVIEW_KEY: previewKey, PREVIEW_SECOND_KEY: secondKey },
      stdio: 'inherit'
    });
    const [code] = await once(child, 'exit');
    if (code !== 0) throw new Error('Integration smoke failed');
  }

  if (lifecycle) {
    await proveLifecycle({ db, runtime, url, access, smoke });
  } else if (beta) {
    async function signInWhilePaused(key) {
      const response = await fetch(new URL('/?/signIn&fixtureEnrollmentPaused', url), {
        method: 'POST',
        headers: { origin: url.origin, accept: 'text/html' },
        body: new URLSearchParams({ previewKey: key }),
        redirect: 'manual'
      });
      if (response.status === 503) {
        assert.equal(response.headers.get('set-cookie'), null);
        assert.match(await response.text(), /New enrollment is paused/);
      }
      return response.status;
    }

    assert.equal(await signInWhilePaused(previewKey), 503);
    assert.equal(await db.prepare('SELECT count(*) FROM drive_beta_members').first('count(*)'), 0);
    const seed = unstable_splitSqlQuery(await readFile('tests/fixtures/beta-usage.sql', 'utf8'));
    await db.batch(seed.map((statement) => db.prepare(statement)));
    await smoke('tests/beta_smoke.py');
    const pausedStatuses = await Promise.all([previewKey, secondKey].map(signInWhilePaused));
    assert.deepEqual(pausedStatuses.sort(), [303, 503]);
  } else {
    await smoke('tests/transfers_smoke.py');
  }
} finally {
  await runtime.dispose();
}
