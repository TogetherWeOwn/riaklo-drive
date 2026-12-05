import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { unstable_splitSqlQuery } from 'wrangler';

const bundle = '.svelte-kit/support-worker';
const runtime = new Miniflare(convertV4MiniflareOptions({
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
    CF_WEB_ANALYTICS_TOKEN: '00000000000000000000000000000000'
  },
  serviceBindings: { ASSETS: () => new Response(null, { status: 404 }) },
  d1Databases: ['SUPPORT_DB'],
  ratelimits: { SUPPORT_RATE_LIMIT: { namespace_id: '80843', simple: { limit: 10, period: 60 } } }
}));

try {
  const url = await runtime.ready;
  const db = await runtime.getD1Database('SUPPORT_DB');
  const statements = unstable_splitSqlQuery(await readFile('support-migrations/0001_messages.sql', 'utf8'));
  await db.batch(statements.map((statement) => db.prepare(statement)));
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
  console.log('Support smoke passed: public pages, RUM, clean report URLs, validation, durable writes and retry deduplication.');
} finally {
  await runtime.dispose();
}
