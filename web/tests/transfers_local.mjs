import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readdir, readFile } from 'node:fs/promises';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { unstable_splitSqlQuery } from 'wrangler';

const compatibilityDate = '2026-12-04';
const previewKey = crypto.randomUUID();
const secondKey = crypto.randomUUID();
const access = crypto.randomUUID();

const runtime = new Miniflare(convertV4MiniflareOptions({
  host: '127.0.0.1',
  port: 0,
  workers: [
    {
      name: 'web', compatibilityDate, modules: true, scriptPath: '.svelte-kit/transfer-worker/worker.js',
      bindings: {
        PREVIEW_HOST: '127.0.0.1', PREVIEW_MODE: 'library', PREVIEW_KEY: previewKey, PREVIEW_SECOND_KEY: secondKey,
        CF_WEB_ANALYTICS_TOKEN: '00000000000000000000000000000000'
      },
      serviceBindings: { DRIVE_STORAGE: 'api', ASSETS: () => new Response(null, { status: 404 }) },
      outboundService: 'mock',
      d1Databases: ['DRIVE_LIBRARY'],
      durableObjects: { PREVIEW_WORKSPACES: { className: 'PreviewWorkspace', useSQLite: true }, DRIVE_UPLOADS: { className: 'TransferUpload', useSQLite: true } }
    },
    {
      name: 'api', compatibilityDate, modulesRoot: '../workers/api/build',
      modules: [
        { type: 'ESModule', path: '../workers/api/build/index.js' },
        { type: 'CompiledWasm', path: '../workers/api/build/index_bg.wasm' }
      ],
      bindings: {
        KOFRA_S3_ENDPOINT: 'https://fixtures.invalid', KOFRA_S3_REGION: 'test',
        KOFRA_S3_BUCKET: 'drive-fixtures', KOFRA_S3_PREFIX: 'lanes/drivetransfers',
        KOFRA_S3_ACCESS_KEY_ID: access, KOFRA_S3_SECRET_ACCESS_KEY: crypto.randomUUID()
      },
      outboundService: 'mock'
    },
    {
      name: 'mock', compatibilityDate, modules: true, scriptPath: 'tests/mock-s3/worker.mjs',
      bindings: { MOCK_ACCESS_ID: access },
      durableObjects: { FIXTURES: { className: 'Fixture', useSQLite: true } }
    }
  ]
}));

try {
  const url = await runtime.ready;
  const db = await runtime.getD1Database('DRIVE_LIBRARY', 'web');
  for (const migration of (await readdir('migrations')).filter((name) => name.endsWith('.sql')).sort()) {
    const statements = unstable_splitSqlQuery(await readFile(`migrations/${migration}`, 'utf8'));
    await db.batch(statements.map((statement) => db.prepare(statement)));
  }
  const smoke = spawn('python3', ['tests/transfers_smoke.py'], {
    env: { ...process.env, TRANSFER_TEST_URL: url.origin, PREVIEW_KEY: previewKey, PREVIEW_SECOND_KEY: secondKey },
    stdio: 'inherit'
  });
  const [code] = await once(smoke, 'exit');
  process.exitCode = code ?? 1;
} finally {
  await runtime.dispose();
}
