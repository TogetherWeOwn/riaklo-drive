import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { unstable_splitSqlQuery } from 'wrangler';

const bundle = '.svelte-kit/support-worker';
const issuer = 'https://account.example.test';
const driveOrigin = 'https://drive.example.test';
const workerOptions = {
  host: '127.0.0.1',
  port: 0,
  compatibilityDate: '2026-12-04',
  modulesRoot: bundle,
  modules: [
    { type: 'ESModule', path: bundle + '/worker.js' },
    ...(await readdir(bundle)).filter((name) => name.endsWith('.html'))
      .map((name) => ({ type: 'Text', path: bundle + '/' + name }))
  ],
  bindings: {
    APP_NAME: 'Synthetic workspace',
    CF_WEB_ANALYTICS_TOKEN: '00000000000000000000000000000000',
    DRIVE_CORE_ISSUER: issuer,
    DRIVE_CORE_SSO_ENABLED: 'false',
    DRIVE_PAID_PILOT_ENABLED: 'false'
  },
  serviceBindings: { ASSETS: () => new Response(null, { status: 404 }) },
  d1Databases: ['SUPPORT_DB', 'DRIVE_LIBRARY'],
  durableObjects: { DRIVE_CORE_SESSIONS: { className: 'CoreSession', useSQLite: true } },
  ratelimits: {
    SUPPORT_RATE_LIMIT: { namespace_id: '80843', simple: { limit: 10, period: 60 } },
    SIGNIN_RATE_LIMIT: { namespace_id: '80844', simple: { limit: 10, period: 60 } }
  }
};
const runtime = new Miniflare(convertV4MiniflareOptions(workerOptions));

function formAction(policy) {
  return policy.split('; ').find((directive) => directive.startsWith('form-action '));
}

try {
  const url = await runtime.ready;
  for (const [path, status, referrer] of [
    ['/', 200, 'same-origin'],
    ['/support/report', 200, 'no-referrer'],
    ['/support/report?requestId=synthetic', 303, 'no-referrer'],
    ['/edge-security-missing', 404, 'no-referrer'],
    ['/health', 200, 'no-referrer']
  ]) {
    const response = await fetch(new URL(path, url), { redirect: 'manual', headers: { accept: 'text/html' } });
    assert.equal(response.status, status);
    assert.equal(response.headers.get('strict-transport-security'), 'max-age=31536000');
    assert.equal(response.headers.get('x-frame-options'), 'DENY');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('permissions-policy'), 'camera=(), geolocation=(), microphone=()');
    assert.equal(response.headers.get('referrer-policy'), referrer);
    const policy = response.headers.get('content-security-policy');
    assert.match(policy, /frame-ancestors 'none'/);
    const body = await response.text();
    if (status === 303) {
      assert.equal(response.headers.get('location'), '/support/report#');
      assert.equal(body, '');
    } else if (path !== '/health') {
      assert.equal(formAction(policy), "form-action 'self'");
      const nonce = policy.match(/script-src 'nonce-([^']+)' 'strict-dynamic'/)[1];
      assert.match(policy, /connect-src 'self' https:\/\/cloudflareinsights\.com/);
      const scripts = [...body.matchAll(/<script\b[^>]*>/g)].map(([tag]) => tag);
      assert.ok(scripts.some((tag) => tag.includes('beacon.min.js')));
      assert.ok(scripts.every((tag) => tag.includes(`nonce="${nonce}"`)));
    }
  }
  for (const [binding, directory] of [['SUPPORT_DB', 'support-migrations'], ['DRIVE_LIBRARY', 'migrations']]) {
    const database = await runtime.getD1Database(binding);
    for (const migration of (await readdir(directory)).filter((name) => name.endsWith('.sql')).sort()) {
      const statements = unstable_splitSqlQuery(await readFile(`${directory}/${migration}`, 'utf8'));
      await database.batch(statements.map((statement) => database.prepare(statement)));
    }
  }
  const db = await runtime.getD1Database('SUPPORT_DB');
  const { stdout } = await promisify(execFile)('python3', ['tests/support_smoke.py', url.origin]);
  const ids = JSON.parse(stdout);
  const rows = await db.prepare(`
    SELECT id, kind, request_id, reported_request_id, reply_email, message
    FROM support_messages ORDER BY kind
  `).all();
  assert.deepEqual(rows.results, [
    { id: ids.contactId, kind: 'contact', request_id: ids.contactRequestId,
      reported_request_id: null, reply_email: 'synthetic@example.test', message: 'Synthetic support question.' },
    { id: ids.reportId, kind: 'report', request_id: ids.reportRequestId,
      reported_request_id: ids.reportedRequestId, reply_email: null, message: 'Synthetic problem report.' }
  ]);

  const now = Date.now();
  const threeYears = 1_095 * 24 * 60 * 60 * 1000;
  await db.prepare('UPDATE support_messages SET created_at = ? WHERE id = ?').bind(now - threeYears, ids.reportId).run();
  const worker = await runtime.getWorker();
  const scheduled = await worker.scheduled({ scheduledTime: now });
  assert.equal(scheduled.outcome, 'ok');
  assert.equal(await db.prepare('SELECT count(*) FROM support_messages WHERE id = ?').bind(ids.reportId).first('count(*)'), 0);
  assert.equal(await db.prepare('SELECT count(*) FROM support_messages WHERE id = ?').bind(ids.contactId).first('count(*)'), 1);

  const checkout = 'https://checkout.stripe.com';
  for (const [sso, paidPilot, origins] of [
    ['true', 'false', [issuer]],
    ['false', 'true', [checkout]],
    ['true', 'true', [issuer, checkout]]
  ]) {
    await runtime.setOptions(convertV4MiniflareOptions({
      ...workerOptions,
      bindings: {
        ...workerOptions.bindings,
        DRIVE_CORE_SSO_ENABLED: sso,
        DRIVE_CORE_APP_ORIGIN: driveOrigin,
        DRIVE_CORE_CLIENT_ID: 'drive',
        DRIVE_CORE_CLOSURE_KEY: 'A'.repeat(43),
        DRIVE_LIFECYCLE_ENABLED: 'true',
        DRIVE_PAID_PILOT_ENABLED: paidPilot
      }
    }));
    const origin = await runtime.ready;
    for (const [path, expected] of [
      ['/', ["'self'", ...origins]],
      ['/support/report', ["'self'"]]
    ]) {
      const response = await fetch(new URL(path, origin));
      assert.equal(response.status, 200);
      assert.equal(formAction(response.headers.get('content-security-policy')), `form-action ${expected.join(' ')}`);
      await response.body?.cancel();
    }
    if (sso === 'true' && paidPilot === 'false') {
      const response = await runtime.dispatchFetch(driveOrigin + '/?/signIn', {
        method: 'POST',
        redirect: 'manual',
        headers: { accept: 'text/html', origin: driveOrigin, 'cf-connecting-ip': '192.0.2.1' },
        body: new URLSearchParams({ inviteCode: 'a'.repeat(64) })
      });
      assert.equal(response.status, 303);
      const target = new URL(response.headers.get('location'));
      assert.equal(target.origin, issuer);
      assert.equal(target.pathname, '/authorize');
      assert.equal(target.searchParams.get('redirect_uri'), driveOrigin + '/auth/callback');
      await response.body?.cancel();
    }
  }
  console.log('Support smoke passed: public pages, RUM, clean report URLs, validation, durable writes and retry deduplication.');
} finally {
  await runtime.dispose();
}
