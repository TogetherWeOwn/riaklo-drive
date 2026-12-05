import { ok, problem } from '../drive.ts';

const testHost = /^ts-[a-z\d-]+\.[a-z\d-]+\.workers\.dev$/;
const tokenShape = /^[A-Za-z0-9_-]{43}$/;
export const stripeCheckoutOrigin = 'https://checkout.stripe.com';

export type PilotSlot = 'first' | 'second';

export type DriveEntitlement = {
  accountId: string;
  plan: 'drive' | 'bundle' | null;
  canExport: boolean;
  storageBytes: number;
};

export function pilotConfig(
  host: string, service?: Pick<Fetcher, 'fetch'>, origin?: string, first?: string, second?: string
) {
  if (!testHost.test(host) || !service || !origin || !first || !second ||
      !tokenShape.test(first) || !tokenShape.test(second) || first === second) return;
  const core = URL.parse(origin);
  if (!core || core.origin !== origin || core.protocol !== 'https:' || core.port ||
      !testHost.test(core.hostname) || core.hostname === host ||
      core.hostname.split('.').slice(1).join('.') !== host.split('.').slice(1).join('.')) return;
  return new PaidPilot(service, core, { first, second });
}

class PaidPilot {
  private readonly service: Pick<Fetcher, 'fetch'>;
  private readonly origin: URL;
  private readonly tokens: Record<PilotSlot, string>;

  constructor(service: Pick<Fetcher, 'fetch'>, origin: URL, tokens: Record<PilotSlot, string>) {
    this.service = service;
    this.origin = origin;
    this.tokens = tokens;
  }

  private request(slot: PilotSlot, path: string, body?: string) {
    return this.service.fetch(new URL(path, this.origin).href, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${this.tokens[slot]}`, 'content-type': 'application/json' },
      body, redirect: 'manual', signal: AbortSignal.timeout(5000)
    });
  }

  async entitlement(slot: PilotSlot): Promise<DriveEntitlement> {
    const response = await this.request(slot, '/billing/v1/entitlements');
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Core entitlement unavailable');
    }
    const view = await response.json<Record<string, unknown>>();
    if (!view || typeof view.account_id !== 'string' || view.account_id.length === 0 || view.account_id.length > 200 ||
        !Array.isArray(view.active_plans) || !Array.isArray(view.apps) || !Array.isArray(view.export_apps) ||
        typeof view.bundle_active !== 'boolean' || typeof view.included_storage_bytes !== 'number' ||
        !Number.isSafeInteger(view.included_storage_bytes) || view.included_storage_bytes < 0) {
      throw new Error('Invalid core entitlement');
    }
    let plan: DriveEntitlement['plan'] = null;
    if (view.apps.includes('drive')) {
      if (view.bundle_active && view.active_plans.includes('bundle')) plan = 'bundle';
      else if (view.active_plans.includes('drive')) plan = 'drive';
    }
    return {
      accountId: view.account_id, plan,
      canExport: view.export_apps.includes('drive'),
      storageBytes: plan ? view.included_storage_bytes : 0
    };
  }

  async checkout(slot: PilotSlot) {
    const response = await this.request(slot, '/billing/checkout', JSON.stringify({ plan: 'drive' }));
    if (!response.ok) {
      await response.body?.cancel();
      return problem(response.status === 409 ? 'checkoutPending' : 'billingUnavailable');
    }
    const body = await response.json<{ url?: unknown }>();
    const url = typeof body?.url === 'string' ? URL.parse(body.url) : null;
    if (url?.origin !== stripeCheckoutOrigin || url.username || url.password) {
      return problem('billingUnavailable');
    }
    return ok(url.href);
  }
}
