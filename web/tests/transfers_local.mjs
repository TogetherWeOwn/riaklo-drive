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

const api = {
  compatibilityDate,
  modulesRoot: '../workers/api/build',
  modules: [
    { type: 'ESModule', path: '../workers/api/build/index.js' },
    { type: 'CompiledWasm', path: '../workers/api/build/index_bg.wasm' }
  ]
};

const webBundle = lifecycle ? '.svelte-kit/lifecycle-worker' : '.svelte-kit/transfer-worker';
if (lifecycle) {
  // Local-only entry point for driving the real scheduled handler deterministically.
  await writeFile(webBundle + '/schedule-test.mjs', `
    import app from './worker.js';
    export * from './worker.js';
    export default {
      fetch(request, env, ctx) {
        const url = new URL(request.url);
        if (url.searchParams.has('fixtureLifecycleOff')) env = { ...env, DRIVE_LIFECYCLE_ENABLED: 'false' };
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
      modulesRoot: webBundle,
      modules: [
        ...(lifecycle ? [{ type: 'ESModule', path: webBundle + '/schedule-test.mjs' }] : []),
        { type: 'ESModule', path: webBundle + '/worker.js' },
        ...(await readdir(webBundle)).filter((name) => name.endsWith('.html'))
          .map((name) => ({ type: 'Text', path: webBundle + '/' + name }))
      ],
      bindings: {
        PREVIEW_HOST: '127.0.0.1', PREVIEW_MODE: 'library', PREVIEW_KEY: previewKey, PREVIEW_SECOND_KEY: secondKey,
        ...(lifecycle ? { DRIVE_LIFECYCLE_ENABLED: 'true', DRIVE_EXPORT_KEY: crypto.randomUUID() + crypto.randomUUID() } : {}),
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
        KOFRA_ACCESS_KEY_ID: access, KOFRA_SECRET_ACCESS_KEY: crypto.randomUUID()
      },
      outboundService: 'mock'
    },
    { ...api, name: 'disabled-api', bindings: { KOFRA_TENANT_ENABLED: 'false' } },
    {
      name: 'mock', compatibilityDate, modules: true, scriptPath: 'tests/mock-s3/worker.mjs',
      bindings: { MOCK_ACCESS_ID: access },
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
  } else {
    await smoke('tests/transfers_smoke.py');
  }
} finally {
  await runtime.dispose();
}
