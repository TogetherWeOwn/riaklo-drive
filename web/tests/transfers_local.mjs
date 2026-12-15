import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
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
const abuse = process.argv.includes('--abuse');
const lifecycle = abuse || process.argv.includes('--lifecycle');
const operatorKey = randomBytes(32).toString('hex');
const alertKey = randomBytes(32).toString('hex');
const beta = process.argv.includes('--beta');
const catalog = await readFile('tests/fixtures/beta-catalog.json', 'utf8');
const observability = process.argv.includes('--observability');
const viewBrowser = process.argv.includes('--view-browser');
const view = viewBrowser || process.argv.includes('--view');
const shares = observability || process.argv.includes('--shares');

const api = {
  compatibilityDate,
  modulesRoot: '../workers/api/build',
  modules: [
    { type: 'ESModule', path: '../workers/api/build/index.js' },
    { type: 'CompiledWasm', path: '../workers/api/build/index_bg.wasm' }
  ]
};

const webBundle = `.svelte-kit/${lifecycle ? 'lifecycle' : shares ? 'share' : 'transfer'}-worker`;
if (lifecycle || beta || shares) {
  // Local-only entry point for invoking scheduled work and toggling a release control.
  await writeFile(webBundle + '/fixture-worker.mjs', `
    import { withEnv } from 'cloudflare:workers';
    import app from './worker.js';
    export * from './worker.js';
    export default {
      fetch(request, env, ctx) {
        const url = new URL(request.url);
        if (url.searchParams.has('fixtureLifecycleOff')) env = { ...env, DRIVE_LIFECYCLE_ENABLED: 'false' };
        if (url.searchParams.has('fixtureEnrollmentPaused')) env = { ...env, DRIVE_ENROLLMENT_PAUSED: 'true' };
        if (url.searchParams.has('fixtureBetaSharesOff')) env = { ...env, DRIVE_BETA_SHARES_ENABLED: 'false' };
        if (url.searchParams.has('fixtureSearchOff')) env = { ...env, DRIVE_SEARCH_ENABLED: 'false' };
        if (url.searchParams.has('fixtureReadOnly')) env = { ...env, DRIVE_READ_ONLY: 'true' };
        if (url.pathname !== '/__scheduled') {
          return withEnv(env, () => app.fetch(request, env, ctx));
        }
        if (url.searchParams.has('fixtureStorageUnavailable')) {
          env = { ...env, DRIVE_STORAGE: { fetch: () => new Response(null, { status: 503 }) } };
        }
        const deferred = [];
        const scheduled = app.scheduled({ scheduledTime: Date.now() }, env, {
          waitUntil(task) { deferred.push(task); }
        });
        return Promise.all([scheduled, ...deferred]).then(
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
        ...(lifecycle || beta || shares ? [{ type: 'ESModule', path: webBundle + '/fixture-worker.mjs' }] : []),
        { type: 'ESModule', path: webBundle + '/worker.js' },
        ...(await readdir(webBundle)).filter((name) => name.endsWith('.html'))
          .map((name) => ({ type: 'Text', path: webBundle + '/' + name }))
      ],
      bindings: {
        PREVIEW_HOST: '127.0.0.1', PREVIEW_MODE: 'library', PREVIEW_KEY: previewKey, PREVIEW_SECOND_KEY: secondKey,
        ...(lifecycle || shares ? { DRIVE_LIFECYCLE_ENABLED: 'true', DRIVE_EXPORT_KEY: crypto.randomUUID() + crypto.randomUUID() } : {}),
        BETA_LIMITS_ENABLED: String(beta), BETA_INVITE_CAP: '1', BETA_MAX_FILE_BYTES: '250000000',
        DRIVE_ABUSE_ENABLED: String(abuse || shares), DRIVE_ABUSE_OPERATOR_KEY: operatorKey,
        ...(abuse || shares ? { DRIVE_ABUSE_NOTIFY_URL: 'https://fixtures.invalid/abuse-alert', DRIVE_ABUSE_NOTIFY_KEY: alertKey } : {}),
        ...(shares ? { DRIVE_BETA_SHARES_ENABLED: 'true' } : {}),
        DRIVE_SEARCH_ENABLED: 'true', DRIVE_MAIL_SAVE_ENABLED: 'true',
        CF_WEB_ANALYTICS_TOKEN: '00000000000000000000000000000000'
      },
      serviceBindings: { DRIVE_STORAGE: 'api', ASSETS: () => new Response(null, { status: 404 }) },
      outboundService: 'mock',
      d1Databases: ['DRIVE_LIBRARY'],
      ratelimits: { SIGNIN_RATE_LIMIT: { namespace_id: '21205', simple: { limit: 20, period: 60 } } },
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
      // Stands in for Riaklo Mail, the one Worker that binds Drive's MailSave entrypoint.
      name: 'mail', compatibilityDate, modules: true,
      script: `export default { async fetch(request, env) {
        const { method, args } = await request.json();
        // The mock store accepts only its fixture parts: 5 MiB of a, then 31 bytes of b.
        if (method === 'save') args[3] = new TextEncoder().encode('a'.repeat(5 * 1024 * 1024) + 'b'.repeat(31)).buffer;
        return Response.json(await env.DRIVE[method](...args));
      } };`,
      serviceBindings: { DRIVE: { name: 'web', entrypoint: 'MailSave' } }
    },
    ...(observability ? [{
      ...api, name: 'unavailable-api',
      // Exercise an actual storage Worker 503 by omitting the evaluation catalog.
      bindings: { KOFRA_TENANT_ENABLED: 'false', BETA_LIMITS_ENABLED: 'true' }
    }] : []),
    {
      name: 'mock', compatibilityDate, modules: true, scriptPath: 'tests/mock-s3/worker.mjs',
      bindings: {
        MOCK_ACCESS_ID: access, MOCK_BETA_FAILURES: String(beta), MOCK_ABUSE_NOTIFY_KEY: alertKey,
        // The view smoke stores files of several sizes; the double keeps sizes, never bytes.
        ...(viewBrowser ? { FIXTURE_PROFILE: 'stored' } : view ? { FIXTURE_PROFILE: 'baseline' } : {})
      },
      durableObjects: { FIXTURES: { className: 'Fixture', useSQLite: true } }
    }
  ]
}));

try {
  const url = await runtime.ready;
  const disabled = await runtime.getWorker('disabled-api');
  assert.equal((await disabled.fetch('https://storage.internal/health')).status, 200);
  const missing = await disabled.fetch('https://storage.internal/objects/' + crypto.randomUUID());
  assert.equal(missing.status, 404);
  const missingId = missing.headers.get('x-request-id');
  assert.match(missingId ?? '', /^[0-9a-f-]{36}$/);
  assert.ok((await missing.text()).includes(missingId));
  const db = await runtime.getD1Database('DRIVE_LIBRARY', 'web');
  for (const migration of (await readdir('migrations')).filter((name) => name.endsWith('.sql')).sort()) {
    const statements = unstable_splitSqlQuery(await readFile(`migrations/${migration}`, 'utf8'));
    await db.batch(statements.map((statement) => db.prepare(statement)));
  }
  async function smoke(file, ...args) {
    const child = spawn('python3', [file, ...args], {
      env: { ...process.env, TRANSFER_TEST_URL: url.origin, PREVIEW_KEY: previewKey, PREVIEW_SECOND_KEY: secondKey, DRIVE_ABUSE_OPERATOR_KEY: operatorKey },
      stdio: 'inherit'
    });
    const [code] = await once(child, 'exit');
    if (code !== 0) throw new Error('Integration smoke failed');
  }

  if (observability) {
    const unavailable = await runtime.getWorker('unavailable-api');
    const result = await unavailable.fetch('https://storage.internal/beta/evaluation');
    assert.equal(result.status, 503);
    const id = result.headers.get('x-request-id');
    assert.match(id ?? '', /^[0-9a-f-]{36}$/);
    assert.ok((await result.text()).includes(id));
    await smoke('tests/observability.py');
  } else if (viewBrowser) {
    const child = spawn('node', ['tests/view_browser.mjs', ...process.argv.slice(2).filter((arg) => arg !== '--view-browser')], {
      env: { ...process.env, TRANSFER_TEST_URL: url.origin, PREVIEW_KEY: previewKey, PREVIEW_SECOND_KEY: secondKey },
      stdio: 'inherit'
    });
    const [code] = await once(child, 'exit');
    if (code !== 0) throw new Error('Browser view proof failed');
  } else if (view) {
    await smoke('tests/view_smoke.py');
  } else if (abuse) {
    await smoke('tests/abuse_smoke.py');
    const { results: audit } = await db.prepare('SELECT * FROM drive_abuse_actions ORDER BY seq').all();
    assert.deepEqual(audit.map(({ target, disabled }) => [target, disabled]),
      ['share', 'file', 'account', 'share'].flatMap((target) => [[target, 1], [target, 0]]));
    assert.ok(audit.every((row) => row.actor === 'preview-operator' && /^[a-f0-9-]{36}$/.test(row.request_id)));
    const outstanding = db.prepare('SELECT notified_at FROM drive_abuse_reports');
    assert.equal(await outstanding.first('notified_at'), null);
    assert.equal((await runtime.dispatchFetch(url.origin + '/__scheduled')).status, 204);
    assert.ok(await outstanding.first('notified_at'), 'Operator notification was not delivered');

    const at = Date.now();
    const id = crypto.randomUUID();
    const key = randomBytes(32).toString('hex');
    const hash = createHash('sha256').update(key).digest('hex');
    await db.prepare(`INSERT INTO drive_shares (id, key_hash, account_id, file_id, expires_at)
      SELECT ?1, ?2, account_id, file_id, ?3 FROM drive_shares LIMIT 1`).bind(id, hash, at + 60_000).run();
    const path = url.origin + '/share/' + id;
    const init = { headers: { cookie: 'drive_share=' + key } };
    assert.equal((await runtime.dispatchFetch(path, init)).status, 200);
    await db.prepare('UPDATE drive_shares SET expires_at = ? WHERE id = ?').bind(at, id).run();
    assert.equal((await runtime.dispatchFetch(path, init)).status, 404);
    assert.equal((await runtime.dispatchFetch(path + '/download', init)).status, 404);
    await db.prepare('DELETE FROM drive_entries WHERE (account_id, id) IN (SELECT account_id, file_id FROM drive_shares WHERE id = ?)')
      .bind(id).run();
    assert.ok(await db.prepare('SELECT revoked_at FROM drive_shares WHERE id = ?').bind(id).first('revoked_at'),
      'Purging the entry must revoke its links before the file ID can be reused');
    console.log('Audit transitions, operator notification and link expiry passed.');
  } else if (lifecycle) {
    await smoke('tests/abuse_smoke.py', 'off');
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
  } else if (shares) {
    await smoke('tests/share_smoke.py', 'prepare', '--local-read-only');
    const undelivered = db.prepare('SELECT count(*) AS count FROM drive_abuse_reports WHERE notified_at IS NULL');
    assert.equal(await undelivered.first('count'), 3);
    assert.equal((await runtime.dispatchFetch(url.origin + '/__scheduled')).status, 204);
    assert.equal(await undelivered.first('count'), 0, 'Folder share reports must reach the operator notification path');
    const [sharePath, , key] = (await readFile('.svelte-kit/share-expiry-fixture.cookie', 'utf8')).trim().split('\n');
    const shareId = sharePath.split('/').at(-1);
    await db.prepare(`
      WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 30)
      INSERT INTO drive_abuse_reports (request_id, share_id, reason, created_at)
      SELECT 'rate-fixture-' || n, ?1, 'other', ?2 FROM seq
    `).bind(shareId, Date.now()).run();
    const report = (reason) => runtime.dispatchFetch(url.origin + sharePath + '?/report', {
      method: 'POST',
      headers: { accept: 'text/html', origin: url.origin, cookie: 'drive_share=' + key },
      body: new URLSearchParams({ reason })
    });
    assert.equal((await report('other')).status, 429);
    assert.equal((await report('child-safety')).status, 200);
    const changed = await db.prepare(`
      UPDATE drive_shares SET expires_at = ?, created_at = ?
      WHERE id = ? AND expires_at - created_at = 3600000
    `).bind(Date.now() - 1000, Date.now() - 3601000,
      (await readFile('.svelte-kit/share-expiry-fixture', 'utf8')).trim()).run();
    assert.equal(changed.meta.changes, 1, 'Expected one member-selected one-hour link');
    await smoke('tests/share_smoke.py', 'expired');
  } else {
    await smoke('tests/transfers_smoke.py');
    const mail = await runtime.getWorker('mail');
    const drive = async (method, ...args) => (await mail.fetch('https://mail.internal/', {
      method: 'POST', body: JSON.stringify({ method, args })
    })).json();
    const member = '4fb28b99-fb58-4396-8ca6-cc8450dee650';
    const operation = crypto.randomUUID();
    assert.deepEqual(await drive('find', member, operation), { ok: false, problem: 'missing' });
    const saved = await drive('save', member, operation, 'agenda.md');
    assert.deepEqual(saved, { ok: true, value: { id: operation, name: 'agenda.md' } });
    assert.deepEqual(await drive('save', member, operation, 'agenda.md'), saved, 'a retried save returns the first file');
    assert.deepEqual(await drive('find', member, operation), saved);
    const row = await db.prepare('SELECT account_id, parent_id, size, pending_size FROM drive_entries WHERE id = ?').bind(operation).first();
    assert.deepEqual(row, { account_id: member, parent_id: null, size: 5 * 1024 * 1024 + 31, pending_size: null });
    assert.deepEqual(await drive('save', crypto.randomUUID(), crypto.randomUUID(), 'x.md'), { ok: false, problem: 'unauthorized' },
      'an account without a Drive seat gets no file');
    assert.deepEqual(await drive('find', 'cf4ecb1b-6812-4244-a299-fcb65f6762db', operation), { ok: false, problem: 'missing' },
      'another member cannot see the file');
    await db.prepare("INSERT INTO drive_active_restrictions (target, account_id, target_id) VALUES ('account', ?1, ?1)").bind(member).run();
    assert.deepEqual(await drive('save', member, crypto.randomUUID(), 'y.md'), { ok: false, problem: 'unauthorized' });
    console.log('Mail saves into Drive once per operation, only for seated members.');
  }
} finally {
  await runtime.dispose();
}
