import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { unstable_splitSqlQuery } from 'wrangler';
import { proveLifecycle } from './lifecycle_local.mjs';
import { proveStaffAccess, realSite } from './staff_access_local.mjs';
import { mockS3Modules } from './fixtures/mock-s3.ts';

const compatibilityDate = '2026-12-04';
const previewKey = crypto.randomUUID();
const secondKey = crypto.randomUUID();
const access = crypto.randomUUID();
const storageSecret = crypto.randomUUID();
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
const mailCases = !lifecycle && !beta && !shares && !view;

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
        if (url.searchParams.has('fixtureLibraryUnavailable')) {
          env = { ...env, DRIVE_LIBRARY: { prepare() { throw new Error('Library unavailable'); } } };
        }
        if (url.searchParams.has('fixtureExpiryDuringLookup')) {
          const db = env.DRIVE_LIBRARY;
          const prepare = (sql) => ({
            bind: (...args) => ({
              async first(column) {
                const value = await db.prepare(sql).bind(...args).first(column);
                if (value == null) return value;
                // Deliver a valid lookup result exactly as its link expires.
                await new Promise(resolve => setTimeout(resolve, 10));
                return column === 'expiresAt' ? Date.now() : { ...value, expiresAt: Date.now() };
              }
            })
          });
          env = { ...env, DRIVE_LIBRARY: { prepare } };
        }
        if (url.searchParams.has('fixtureLifecycleOff')) env = { ...env, DRIVE_LIFECYCLE_ENABLED: 'false' };
        if (url.searchParams.has('fixtureEnrollmentPaused')) env = { ...env, DRIVE_ENROLLMENT_PAUSED: 'true' };
        if (url.searchParams.has('fixtureBetaSharesOff')) env = { ...env, DRIVE_BETA_SHARES_ENABLED: 'false' };
        if (url.searchParams.has('fixtureSearchOff')) env = { ...env, DRIVE_SEARCH_ENABLED: 'false' };
        if (url.searchParams.has('fixtureReadOnly')) env = { ...env, DRIVE_READ_ONLY: 'true' };
        const outage = url.searchParams.get('fixtureStorageUnavailable');
        if (outage === 'fetch') {
          const storage = env.DRIVE_STORAGE;
          env = {
            ...env,
            DRIVE_STORAGE: {
              async fetch(input, init) {
                const response = await storage.fetch(input, init);
                return response.ok ? Response.json('://storage-outage.invalid') : response;
              }
            }
          };
        } else if (outage !== null) {
          env = { ...env, DRIVE_STORAGE: { fetch: () => new Response(null, { status: 503 }) } };
        }
        const exportSigningRoute = url.pathname === '/api/export' || url.pathname === '/api/export/download';
        if (env.DRIVE_EXPORT_KEY !== undefined && !exportSigningRoute) {
          const { DRIVE_EXPORT_KEY: _, ...withoutExportKey } = env;
          env = withoutExportKey;
        }
        if (url.pathname !== '/__scheduled') {
          return withEnv(env, () => app.fetch(request, env, ctx));
        }
        const deferred = [];
        const scheduled = withEnv(env, () => app.scheduled({ scheduledTime: Date.now() }, env, {
          waitUntil(task) { deferred.push(task); }
        }));
        return Promise.all([scheduled, ...deferred]).then(
          () => new Response(null, { status: 204 }),
          (error) => new Response(error.message, { status: 500 })
        );
      }
    };
  `);
}

const mailKey = randomBytes(32).toString('hex');
const webModules = async () => [
  { type: 'ESModule', path: webBundle + '/worker.js' },
  ...(await readdir(webBundle)).filter((name) => name.endsWith('.html')).map((name) => ({ type: 'Text', path: webBundle + '/' + name }))
];
const mailSite = async (name, bindings) => ({
  name, compatibilityDate, modulesRoot: webBundle, modules: await webModules(),
  bindings: { DRIVE_MAIL_SAVE_ENABLED: 'true', ...bindings },
  serviceBindings: { DRIVE_STORAGE: 'api', ASSETS: () => new Response(null, { status: 404 }) },
  outboundService: 'mock', d1Databases: ['DRIVE_LIBRARY'],
  durableObjects: { PREVIEW_WORKSPACES: { className: 'PreviewWorkspace', useSQLite: true }, DRIVE_UPLOADS: { className: 'TransferUpload', useSQLite: true } }
});
const mailWorker = (name, target) => ({
  name, compatibilityDate, modules: true,
  script: `export default { async fetch(request, env) {
    const { method, args } = await request.json();
    // The mock store accepts only its fixture parts: 5 MiB of a, then 31 bytes of b.
    if (method === 'save') args[3] = new TextEncoder().encode('a'.repeat(5 * 1024 * 1024) + 'b'.repeat(31)).buffer;
    return Response.json(await env.DRIVE[method](...args));
  } };`,
  serviceBindings: { DRIVE: { name: target, entrypoint: 'MailSave' } }
});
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
        DRIVE_SEARCH_ENABLED: 'true', DRIVE_MAIL_SAVE_ENABLED: 'true', DRIVE_MAIL_SAVE_KEY: mailKey,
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
        KOFRA_ACCESS_KEY_ID: access, KOFRA_SECRET_ACCESS_KEY: storageSecret,
        BETA_LIMITS_ENABLED: String(beta), BETA_BILLING_CATALOG: catalog
      },
      outboundService: 'mock'
    },
    ...(abuse ? [realSite(await mailSite(), operatorKey)] : []),
    { ...api, name: 'disabled-api', bindings: { KOFRA_TENANT_ENABLED: 'false' } },
    // Each stands in for Riaklo Mail, the one Worker that binds Drive's MailSave entrypoint.
    ...(mailCases ? [mailWorker('mail', 'web'),
    // The same Worker with preview keys but no test host, as on a real site, and with no Mail key.
    await mailSite('web-site', { PREVIEW_HOST: 'drive.riaklo.com', PREVIEW_MODE: 'library', PREVIEW_KEY: previewKey,
      PREVIEW_SECOND_KEY: secondKey, DRIVE_MAIL_SAVE_KEY: mailKey }),
    mailWorker('mail-site', 'web-site'),
    await mailSite('web-keyless', { PREVIEW_HOST: '127.0.0.1', PREVIEW_MODE: 'library', PREVIEW_KEY: previewKey,
      PREVIEW_SECOND_KEY: secondKey }),
    mailWorker('mail-keyless', 'web-keyless')] : []),
    ...(lifecycle ? [mailWorker('mail', 'web')] : []),
    ...(observability ? [{
      ...api, name: 'unavailable-api',
      // Exercise an actual storage Worker 503 by omitting the evaluation catalog.
      bindings: { KOFRA_TENANT_ENABLED: 'false', BETA_LIMITS_ENABLED: 'true' }
    }] : []),
    {
      name: 'mock', compatibilityDate, modules: await mockS3Modules(),
      bindings: {
        MOCK_ACCESS_ID: access, MOCK_SECRET_KEY: storageSecret, MOCK_BETA_FAILURES: String(beta),
        MOCK_ABUSE_NOTIFY_KEY: alertKey, MOCK_GATE: String(mailCases),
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
    const { results: reads } = await db.prepare(`SELECT s.actor, s.operation FROM drive_staff_access s
      JOIN drive_abuse_reports r ON r.request_id = s.report_id`).all();
    assert.deepEqual(reads, [{ actor: 'preview-operator', operation: 'read' }]);
    await proveStaffAccess({ db, runtime, operatorKey });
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
    await proveLifecycle({ db, runtime, url, access, storageSecret, smoke, secondKey });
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
    const { results: infringements } = await db.prepare(`SELECT item_id IN (
      SELECT entry_id FROM drive_abuse_reports WHERE reason = 'copyright') AS copyright FROM drive_repeat_infringements`).all();
    assert.deepEqual(infringements, [{ copyright: 1 }], 'Only the item disabled over a copyright report is kept longer');
    const undelivered = db.prepare('SELECT count(*) AS count FROM drive_abuse_reports WHERE notified_at IS NULL');
    assert.equal(await undelivered.first('count'), 6);
    assert.equal((await runtime.dispatchFetch(url.origin + '/__scheduled')).status, 204);
    assert.equal(await undelivered.first('count'), 0, 'Folder share reports must reach the operator notification path');
    const [sharePath, item, key] = (await readFile('.svelte-kit/share-expiry-fixture.cookie', 'utf8')).trim().split('\n');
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
    const reportId = (await readFile('.svelte-kit/share-expiry-fixture.report', 'utf8')).trim();
    const storedReport = await db.prepare('SELECT share_id, reason FROM drive_abuse_reports WHERE request_id = ?')
      .bind(reportId).first();
    assert.deepEqual(storedReport, { share_id: shareId, reason: 'child-safety' });

    // Allow time for Python startup and both downloads before the shared deadline.
    const now = Date.now();
    const expiresAt = now + 15_000;
    const links = [];
    for (const legacy of [false, true]) {
      const id = crypto.randomUUID();
      const secret = randomBytes(32).toString('hex');
      const hash = createHash('sha256').update(secret).digest('hex');
      const inserted = await db.prepare(`
        INSERT INTO drive_shares (id, key_hash, account_id, file_id, created_at, expires_at)
        SELECT ?, ?, account_id, file_id, ?, ? FROM drive_shares WHERE id = ?
      `).bind(id, hash, legacy ? null : now, expiresAt, shareId).run();
      assert.equal(inserted.meta.changes, 1);
      links.push({ id, url: `/share/${id}?key=${secret}`, download: legacy ? '/download' : '/download/' + item });
    }
    const check = promisify(execFile)('python3', ['tests/share_smoke.py', 'natural-expiry'], {
      env: { ...process.env, TRANSFER_TEST_URL: url.origin }
    });
    check.child.stdin.end(JSON.stringify({ expiresAt, links }));
    const receipts = JSON.parse((await check).stdout);
    for (const { id } of links) {
      const row = await db.prepare(`
        SELECT r.share_id, r.reason FROM drive_abuse_reports r JOIN drive_shares s ON s.id = r.share_id
        WHERE r.request_id = ? AND r.created_at >= s.expires_at
      `).bind(receipts[id]).first();
      assert.deepEqual(row, { share_id: id, reason: 'child-safety' });
    }
    console.log('Both expired link formats denied access and stored reports from already-open pages.');
  } else {
    await smoke('tests/transfers_smoke.py');
    const client = (worker) => runtime.getWorker(worker).then((mail) => async (method, ...args) => (await mail.fetch('https://mail.internal/', {
      method: 'POST', body: JSON.stringify({ method, args })
    })).json());
    const drive = await client('mail');
    const mock = await runtime.getWorker('mock');
    const member = '4fb28b99-fb58-4396-8ca6-cc8450dee650';
    const other = 'cf4ecb1b-6812-4244-a299-fcb65f6762db';
    const size = 5 * 1024 * 1024 + 31;
    const failures = [];
    const expect = (label, actual, expected) => {
      try { assert.deepEqual(actual, expected); } catch { failures.push({ label, actual, expected }); }
    };
    const rows = async (account) => (await db.prepare(`SELECT id, parent_id, name, kind, size, pending_size, modified_at
      FROM drive_entries WHERE account_id = ? ORDER BY id`).bind(account).all()).results;

    // The member's own agenda.md already occupies the root folder.
    const own = crypto.randomUUID();
    await db.prepare(`INSERT INTO drive_entries (account_id, id, parent_id, name, kind, size, added_at, modified_at)
      VALUES (?, ?, NULL, 'agenda.md', 'file', 3, 1, 1)`).bind(member, own).run();
    const before = await rows(member);
    const [first, second, third, fourth, long, longer] = Array.from({ length: 6 }, () => crypto.randomUUID());
    expect('nothing saved yet', await drive('find', member, first), { ok: false, problem: 'missing' });
    const saved = await drive('save', member, first, 'agenda.md');
    expect('a same-name save takes the next free name', saved.value?.name, 'agenda (2).md');
    expect('a second message with the same name gets its own file',
      (await drive('save', member, second, 'agenda.md')).value?.name, 'agenda (3).md');
    expect('a retried save returns the first file', await drive('save', member, first, 'agenda.md'), saved);
    expect('find returns the saved file', await drive('find', member, first), saved);
    const concurrent = await Promise.all([drive('save', member, third, 'agenda.md'), drive('save', member, fourth, 'agenda.md')]);
    expect('concurrent same-name saves both succeed with distinct names',
      concurrent.map((result) => result.value?.name).sort(), ['agenda (4).md', 'agenda (5).md']);
    expect('concurrent saves keep their results on retry',
      await Promise.all([drive('find', member, third), drive('find', member, fourth)]), concurrent);
    const longName = 'Quarterly planning '.repeat(10) + '.pdf';
    // Hold the save's first part upload to look at it before it commits, then race a retry and a lookup with the commit.
    const gate = (step) => mock.fetch('https://mock.internal/gate/' + step, { method: 'POST' });
    const longRows = async () => (await db.prepare(`SELECT id, name, size, pending_size FROM drive_entries
      WHERE account_id = ? AND name LIKE 'Quarterly planning %'`).bind(member).all()).results;
    expect('a save that has not started is not found', await drive('find', member, long), { ok: false, problem: 'missing' });
    await gate('hold');
    const pending = drive('save', member, long, longName);
    // A save that fails before its first part reaches storage must fail the checks below, not hang here.
    await Promise.race([gate('arrival'), pending]);
    const [unsaved, reserved] = await Promise.all([drive('find', member, long), longRows()]);
    const racing = Promise.all([pending, drive('save', member, long, longName), drive('find', member, long)]);
    await gate('release');
    const [kept, retried, raced] = await racing;
    expect('a save that has not committed is not found', unsaved, { ok: false, problem: 'missing' });
    expect('a long name is cut to the limit, keeps its extension and holds its name before it commits',
      [kept.value?.name.length, kept.value?.name.endsWith('.pdf'), reserved],
      [120, true, [{ id: kept.value?.id, name: kept.value?.name, size: 0, pending_size: size }]]);
    expect('a retry during the save returns the same file', retried, kept);
    expect('a lookup during the commit finds nothing or the saved file', raced, raced.ok ? kept : { ok: false, problem: 'missing' });
    expect('after the commit a lookup and a retry return the same file',
      await Promise.all([drive('find', member, long), drive('save', member, long, longName)]), [kept, kept]);
    expect('the save is one complete file', await longRows(), [{ id: kept.value?.id, name: kept.value?.name, size, pending_size: null }]);
    const signIn = await fetch(new URL('/?/signIn', url), {
      method: 'POST', headers: { origin: url.origin }, body: new URLSearchParams({ previewKey }), redirect: 'manual'
    });
    const download = await fetch(new URL('/api/download/' + kept.value?.id, url), {
      headers: { cookie: signIn.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ') }
    });
    const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
    expect('the member downloads the attachment bytes', [download.status, digest(Buffer.from(await download.arrayBuffer()))],
      [200, digest('a'.repeat(5 * 1024 * 1024) + 'b'.repeat(31))]);
    // The member discards a held save in Drive. A retry of its operation answers missing and stores nothing.
    const discarded = crypto.randomUUID();
    await gate('hold');
    const abandoned = drive('save', member, discarded, 'minutes.txt');
    await Promise.race([gate('arrival'), abandoned]);
    const [pendingRow] = (await db.prepare(`SELECT id FROM drive_entries WHERE account_id = ? AND name = 'minutes.txt'`).bind(member).all()).results;
    const discard = fetch(new URL('/?/discard', url), { method: 'POST', redirect: 'manual', body: new URLSearchParams({ id: pendingRow?.id }),
      headers: { origin: url.origin, accept: 'text/html', cookie: signIn.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ') } });
    await gate('release');
    await Promise.all([abandoned, discard]);
    expect('a retry of a discarded save answers missing and stores nothing',
      [await drive('save', member, discarded, 'minutes.txt'), await drive('find', member, discarded),
        (await db.prepare(`SELECT count(*) AS n FROM drive_entries WHERE account_id = ? AND name = 'minutes.txt'`).bind(member).first()).n],
      [{ ok: false, problem: 'missing' }, { ok: false, problem: 'missing' }, 0]);
    const next = (await drive('save', member, longer, longName)).value?.name ?? '';
    expect('its same-name twin stays within the limit', [next.length <= 120, next.endsWith(' (2).pdf')], [true, true]);
    // A long final extension stays whole, the count goes before it, and the stem is cut by whole characters.
    const names = [
      ['Preferences.sublime-settings', 'Preferences.sublime-settings'], ['Preferences.sublime-settings', 'Preferences (2).sublime-settings'],
      ['a'.repeat(104) + '.sublime-settings', 'a'.repeat(103) + '.sublime-settings'],
      ['a'.repeat(104) + '.sublime-settings', 'a'.repeat(99) + ' (2).sublime-settings'],
      ['👩‍👩‍👧'.repeat(15) + '.md', '👩‍👩‍👧'.repeat(14) + '.md'],
      // An extension too long to fit with the count and a stem leaves the whole name as the stem.
      ['b.' + 'x'.repeat(117), 'b.' + 'x'.repeat(117)], ['b.' + 'x'.repeat(117), 'b.' + 'x'.repeat(114) + ' (2)']
    ].map(([raw, name]) => ({ raw, name, operation: crypto.randomUUID() }));
    const named = [];
    for (const { raw, operation } of names) named.push(await drive('save', member, operation, raw));
    expect('names keep the whole extension within 120 characters', named.map((result) => result.value?.name), names.map(({ name }) => name));
    expect('each named save keeps its file on retry',
      await Promise.all(names.map(({ raw, operation }) => drive('save', member, operation, raw))), named);
    expect('Mail cannot look up an entry it did not save', await drive('find', member, own), { ok: false, problem: 'missing' });
    expect('a saved file id is not an operation', await drive('find', member, saved.value?.id), { ok: false, problem: 'missing' });
    expect('another account cannot see the save', await drive('find', other, first), { ok: false, problem: 'missing' });
    const after = await rows(member);
    expect('existing entries are unchanged, names included', after.filter((row) => before.some(({ id }) => id === row.id)), before);
    const added = after.filter((row) => !before.some(({ id }) => id === row.id));
    expect('thirteen files, complete, at the root', added.map((row) => [row.parent_id, row.kind, row.pending_size, row.size]),
      Array(13).fill([null, 'file', null, size]));
    expect('no saved id is an operation id',
      added.some((row) => [first, second, third, fourth, long, longer, ...names.map(({ operation }) => operation)].includes(row.id)), false);

    // Admission follows the narrower Drive session rules.
    const enrolled = crypto.randomUUID();
    await db.prepare('INSERT INTO drive_preview_enrollment (account_id) VALUES (?)').bind(enrolled).run();
    expect('a test site admits only its synthetic preview members',
      await drive('save', enrolled, crypto.randomUUID(), 'x.md'), { ok: false, problem: 'unauthorized' });
    expect('an account without a seat gets no file',
      await drive('save', 'a'.repeat(64), crypto.randomUUID(), 'x.md'), { ok: false, problem: 'unauthorized' });
    const site = await client('mail-site');
    expect('preview enrollment counts for nothing off a test site',
      await site('save', member, crypto.randomUUID(), 'x.md'), { ok: false, problem: 'unauthorized' });
    const seated = 'b'.repeat(64);
    await db.prepare(`INSERT INTO drive_invitations (id, code_hash, expires_at, redeemed_at, account_id)
      VALUES (?, ?, 0, 1, ?)`).bind(crypto.randomUUID(), crypto.randomUUID(), seated).run();
    const seat = crypto.randomUUID();
    const seatSaved = await site('save', seated, seat, 'agenda.md');
    expect('a seat holder saves on a real site', seatSaved.value?.name, 'agenda.md');
    expect('the seat holder cannot be seen from the preview member', await drive('find', member, seat), { ok: false, problem: 'missing' });
    expect('without the Mail key the entrypoint is unavailable',
      await (await client('mail-keyless'))('find', member, first), { ok: false, problem: 'unavailable' });
    for (const account of [member, seated]) {
      await db.prepare("INSERT INTO drive_active_restrictions (target, account_id, target_id) VALUES ('account', ?1, ?1)").bind(account).run();
    }
    expect('a disabled preview member is refused', await drive('find', member, first), { ok: false, problem: 'unauthorized' });
    expect('a disabled seat holder is refused', await site('find', seated, seat), { ok: false, problem: 'unauthorized' });
    if (failures.length) throw new Error('Mail save cases failed:\n' + JSON.stringify(failures, null, 2));
    console.log('Mail saves same-name attachments once each, sees only its own saves, and admits only Drive members.');
  }
} finally {
  await runtime.dispose();
}
