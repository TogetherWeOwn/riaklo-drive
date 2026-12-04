import assert from 'node:assert/strict';
import test from 'node:test';
import { pilotConfig } from '../src/lib/server/paid-pilot.ts';

const host = 'ts-project-pilot-web.test.workers.dev';
const core = 'https://ts-project-pilot-core.test.workers.dev';
const first = 'a'.repeat(43);
const second = 'b'.repeat(43);
const account_id = 'opaque-member';
const entitlement = {
  account_id, active_plans: ['bundle'], bundle_active: true,
  apps: ['drive', 'docs'], export_apps: ['drive', 'docs'], included_storage_bytes: 250_000_000_000
};

test('paid preview requires independent fixture tokens and a same-account workers.dev issuer', () => {
  assert.ok(pilotConfig(host, core, first, second));
  assert.equal(pilotConfig(host, core, first, first), undefined);
  assert.equal(pilotConfig(host, 'https://ts-project-pilot-core.other.workers.dev', first, second), undefined);
  assert.equal(pilotConfig(host, core + '/redirect', first, second), undefined);
  assert.equal(pilotConfig(host, 'http://ts-project-pilot-core.test.workers.dev', first, second), undefined);
  assert.equal(pilotConfig('localhost', core, first, second), undefined);
});

test('each read uses the member bearer and requires an active plan that grants Drive', async (t) => {
  const pilot = pilotConfig(host, core, first, second)!;
  let snapshot = entitlement;
  const fetch = t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    assert.equal(url.href, core + '/billing/v1/entitlements');
    assert.equal(init.redirect, 'error');
    return Response.json(snapshot);
  });

  assert.deepEqual(await pilot.entitlement('first'), {
    accountId: account_id, plan: 'bundle', canExport: true, storageBytes: 250_000_000_000
  });
  assert.equal(new Headers(fetch.mock.calls[0]?.arguments[1]?.headers).get("authorization"), `Bearer ${first}`);

  snapshot = { ...entitlement, active_plans: ['docs'], bundle_active: false, apps: ['docs'], included_storage_bytes: 10_000_000_000 };
  assert.deepEqual(await pilot.entitlement('second'), {
    accountId: account_id, plan: null, canExport: true, storageBytes: 0
  });
  assert.equal(new Headers(fetch.mock.calls[1]?.arguments[1]?.headers).get("authorization"), `Bearer ${second}`);

  snapshot = { ...entitlement, included_storage_bytes: Number.MAX_SAFE_INTEGER + 1 };
  await assert.rejects(pilot.entitlement('first'), /Invalid core entitlement/);
});

test('upgrade posts only the Drive plan and accepts only a Stripe Checkout URL', async (t) => {
  const pilot = pilotConfig(host, core, first, second)!;
  let checkout = 'https://checkout.stripe.com/c/pay/cs_test_fixture';
  t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    assert.equal(url.href, core + '/billing/checkout');
    assert.equal(init.method, 'POST');
    assert.equal(init.body, '{"plan":"drive"}');
    return Response.json({ url: checkout });
  });
  assert.deepEqual(await pilot.checkout('first'), { ok: true, value: checkout });
  checkout = 'https://checkout.stripe.com.example.test/';
  assert.deepEqual(await pilot.checkout('first'), { ok: false, problem: 'billingUnavailable' });
});
