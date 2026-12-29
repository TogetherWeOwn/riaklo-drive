import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { unstable_splitSqlQuery } from 'wrangler';

export async function localSite(previewKey, { seedLibrary = false, revision, quota = false } = {}) {
  const bundle = resolve('.svelte-kit/test-site');
  const modulesRoot = resolve(bundle, 'test-worker');
  const files = await readdir(modulesRoot);
  const compatibilityDate = '2026-12-04';
  const worker = new Miniflare(convertV4MiniflareOptions({
    host: '127.0.0.1',
    workers: [
      {
        name: 'web',
        modulesRoot,
        modules: [
          { type: 'ESModule', path: resolve(modulesRoot, 'worker.js') },
          ...files.filter((name) => name.endsWith('.html')).map((name) => ({
            type: 'Text', path: resolve(modulesRoot, name)
          }))
        ],
        compatibilityDate,
        assets: {
          directory: resolve(bundle, 'cloudflare'),
          binding: 'ASSETS',
          routerConfig: { has_user_worker: true },
          run_worker_first: ['/*', '!/_app/*']
        },
        bindings: {
          APP_NAME: 'Files fixture',
          ...(revision ? { GIT_SHA: revision } : {}),
          CF_WEB_ANALYTICS_TOKEN: '00000000000000000000000000000000',
          PREVIEW_HOST: '127.0.0.1',
          PREVIEW_KEY: previewKey,
          PREVIEW_SECOND_KEY: crypto.randomUUID(),
          PREVIEW_MODE: 'library',
          ...(quota ? { BETA_LIMITS_ENABLED: 'true', BETA_INVITE_CAP: '1', BETA_MAX_FILE_BYTES: '250000000' } : {}),
          DRIVE_LIFECYCLE_ENABLED: 'true',
          DRIVE_SEARCH_ENABLED: 'true',
          DRIVE_EXPORT_KEY: crypto.randomUUID() + crypto.randomUUID()
        },
        serviceBindings: { DRIVE_STORAGE: 'storage' },
        d1Databases: ['DRIVE_LIBRARY'],
        ratelimits: { SIGNIN_RATE_LIMIT: { namespace_id: '21203', simple: { limit: 20, period: 60 } } },
        durableObjects: {
          PREVIEW_WORKSPACES: { className: 'PreviewWorkspace', useSQLite: true },
          DRIVE_UPLOADS: { className: 'TransferUpload', useSQLite: true }
        }
      },
      { name: 'storage', compatibilityDate, modules: true, scriptPath: 'tests/fixtures/a11y-storage.mjs' }
    ]
  }));
  try {
    const db = await worker.getD1Database('DRIVE_LIBRARY', 'web');
    const migrations = (await readdir('migrations'))
      .filter((name) => name.endsWith('.sql')).sort().map((name) => `migrations/${name}`);
    const sqlFiles = seedLibrary ? [...migrations, 'tests/fixtures/library.sql'] : migrations;
    for (const sqlFile of sqlFiles) {
      const statements = unstable_splitSqlQuery(await readFile(sqlFile, 'utf8'));
      await db.batch(statements.map((statement) => db.prepare(statement)));
    }
    return worker;
  } catch (error) {
    await worker.dispose();
    throw error;
  }
}
