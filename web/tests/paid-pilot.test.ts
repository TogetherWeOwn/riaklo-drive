import assert from 'node:assert/strict';
import test from 'node:test';
import { pilotConfig } from '../src/lib/server/paid-pilot.ts';

const host = 'ts-project-pilot-web.test.workers.dev';
const core = 'https://ts-project-pilot-core.test.workers.dev';
const first = 'a'.repeat(43);
const second = 'b'.repeat(43);
const unusedService = { fetch: async () => { throw new Error('Unexpected request'); } };
const account_id = 'opaque-member';
const entitlement = {
  account_id, active_plans: ['bundle'], bundle_active: true,
  apps: ['drive', 'docs'], export_apps: ['drive', 'docs'], included_storage_bytes: 250_000_000_000
};

test('paid preview requires independent fixture tokens and a same-account workers.dev issuer', () => {
  assert.ok(pilotConfig(host, unusedService, core, first, second));
  assert.equal(pilotConfig(host, unusedService, core, first, first), undefined);
  assert.equal(pilotConfig(host, unusedService, 'https://ts-project-pilot-core.other.workers.dev', first, second), undefined);
  assert.equal(pilotConfig(host, unusedService, core + '/redirect', first, second), undefined);
  assert.equal(pilotConfig(host, unusedService, 'http://ts-project-pilot-core.test.workers.dev', first, second), undefined);
  assert.equal(pilotConfig('localhost', unusedService, core, first, second), undefined);
});

test('each read uses the member bearer and requires an active plan that grants Drive', async () => {
  let snapshot = entitlement;
  const authorization: (string | null)[] = [];
  const pilot = pilotConfig(host, { fetch: async (url, init) => {
    assert.equal(url, core + '/billing/v1/entitlements');
    assert.equal(init?.redirect, 'manual');
    authorization.push(new Headers(init?.headers).get('authorization'));
    return Response.json(snapshot);
  } }, core, first, second)!;

  assert.deepEqual(await pilot.entitlement('first'), {
    accountId: account_id, plan: 'bundle', canExport: true, storageBytes: 250_000_000_000
  });
  assert.equal(authorization[0], `Bearer ${first}`);

  snapshot = { ...entitlement, active_plans: ['docs'], bundle_active: false, apps: ['docs'], included_storage_bytes: 10_000_000_000 };
  assert.deepEqual(await pilot.entitlement('second'), {
    accountId: account_id, plan: null, canExport: true, storageBytes: 0
  });
  assert.equal(authorization[1], `Bearer ${second}`);

  snapshot = { ...entitlement, included_storage_bytes: Number.MAX_SAFE_INTEGER + 1 };
  await assert.rejects(pilot.entitlement('first'), /Invalid core entitlement/);
});

test('upgrade posts only the Drive plan and accepts only a Stripe Checkout URL', async () => {
  let checkout = 'https://checkout.stripe.com/c/pay/cs_test_fixture';
  const pilot = pilotConfig(host, { fetch: async (url, init) => {
    assert.equal(url, core + '/billing/checkout');
    assert.equal(init?.method, 'POST');
    assert.equal(init?.body, '{"plan":"drive"}');
    return Response.json({ url: checkout });
  } }, core, first, second)!;
  assert.deepEqual(await pilot.checkout('first'), { ok: true, value: checkout });
  checkout = 'https://checkout.stripe.com.example.test/';
  assert.deepEqual(await pilot.checkout('first'), { ok: false, problem: 'billingUnavailable' });
});
