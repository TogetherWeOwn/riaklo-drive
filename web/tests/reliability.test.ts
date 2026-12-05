import assert from 'node:assert/strict';
import { test } from 'node:test';
import { breaches, monitoringStart, PROBE_INTERVAL, probes, readout } from '../../workers/reliability/report.ts';
import { probe } from '../../workers/reliability/worker.ts';

const end = Date.parse('2026-12-05T00:00:00Z');
const now = end + PROBE_INTERVAL;
const config = {
  DRIVE_SIGNALS_DATASET: 'test-signals',
  DRIVE_UPTIME_DATASET: 'test-uptime',
  DRIVE_RELIABILITY_START: '2026-10-01T00:00:00Z'
};

test('uptime allows exactly 0.1% failed observations and the signed-in gate rejects exactly 0.5%', async () => {
  const report = await readout(config, async (query, params) => {
    if (query.includes('"test-signals"')) {
      assert.equal(params.start, '2026-11-28T00:00:00.000Z');
      assert.equal(params.end, '2026-12-05T00:00:00.000Z');
      assert.match(query, /blob2 = 'signed_in'/);
      return [{ status: '200', requests: '198' }, { status: 404, requests: 1 }, { status: 599, requests: 1 }];
    }
    const expected = params.start === '2026-11-05T00:00:00.000Z' ? 8_640 : 2_016;
    return [
      { probe: 'public', observed: 1_000, failed: 1, recentObserved: 12 },
      { probe: 'account', observed: expected - 1, failed: Math.ceil(expected / 1_000), recentObserved: 11 }
    ];
  }, now);
  const [publicPage] = report.uptime30d;
  assert.equal(publicPage.percent, 99.9);
  assert.equal(publicPage.breach, false);
  assert.equal(publicPage.missing, 7_640);
  assert.equal(publicPage.recentMissing, 0);
  assert.deepEqual(report.signedIn7d, {
    completeWindow: true, requests: 200, errors: 1, percent: 0.5, breach: true
  });
  assert.deepEqual(breaches(report), ['account_uptime_breach', 'account_probe_gaps', 'signed_in_5xx_breach']);
});

test('warmup and empty signed-in traffic leave the gates unproven', async () => {
  const report = await readout({
    ...config, DRIVE_RELIABILITY_START: '2026-12-04T23:55:00Z'
  }, async (query) => query.includes('"test-uptime"') ? [
    { probe: 'public', observed: 1, failed: 0, recentObserved: 1 },
    { probe: 'account', observed: 1, failed: 0, recentObserved: 1 }
  ] : [], now);
  const [publicPage] = report.uptime30d;
  assert.equal(publicPage.expected, 1);
  assert.equal(publicPage.completeWindow, false);
  assert.equal(report.signedIn7d.completeWindow, false);
  assert.equal(report.signedIn7d.percent, null);
  assert.deepEqual(breaches(report), []);
});

test('the monitoring start is aligned and independent of the operator time zone', () => {
  assert.equal(monitoringStart('2026-12-05T00:00:00+00:00'), end);
  assert.throws(() => monitoringStart('2026-12-05T00:00:00'), /UTC five-minute boundary/);
  assert.throws(() => monitoringStart('2026-12-05T00:02:00Z'), /UTC five-minute boundary/);
  assert.throws(() => monitoringStart(undefined), /UTC five-minute boundary/);
});

test('the account probe expects the guest gate and its visible request ID', async () => {
  const account = probes[2];
  const origin = new URL('https://probe.example.test');
  const headers = { 'content-type': 'text/html; charset=utf-8', 'x-request-id': 'test-request-id' };
  const page = 'Sign in to continue. Request ID test-request-id';
  const fetchPage = async (target: URL, init: RequestInit) => {
    assert.equal(target.href, 'https://probe.example.test/data');
    assert.equal(init.redirect, 'manual');
    assert.equal(new Headers(init.headers).get('cookie'), null);
    return new Response(page, { status: 401, headers });
  };
  assert.equal(await probe(origin, account, fetchPage as typeof fetch), true);
  assert.equal(await probe(origin, account, async () => new Response(page, { status: 503, headers })), false);
  assert.equal(await probe(origin, account, async () => new Response(account.marker, { status: 401, headers })), false);
});
