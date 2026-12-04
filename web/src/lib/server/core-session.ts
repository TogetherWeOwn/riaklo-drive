import { DurableObject } from 'cloudflare:workers';
import type { WorkerEnv } from './core';
import { accountSession, coreIssuer, tokenGrant, type CoreIdentity, type Grant } from './core-oidc';

export class CoreSession extends DurableObject<WorkerEnv> {
  private inFlight?: Promise<CoreIdentity | null>;

  async open(grant: Grant) {
    await this.ctx.storage.transaction(async (txn) => {
      await txn.setAlarm(grant.until);
      await txn.put('grant', grant);
    });
  }

  identity() {
    // All simultaneous requests for this app session share one validation or refresh.
    return this.inFlight ??= this.validate().finally(() => { this.inFlight = undefined; });
  }

  private async validate() {
    const grant = await this.ctx.storage.get<Grant>('grant');
    const api = this.env.DRIVE_CORE_API;
    if (!grant || !api || grant.issuer !== coreIssuer(this.env) || grant.client !== this.env.DRIVE_CORE_CLIENT_ID) return null;
    const core = { api, issuer: grant.issuer };
    if (grant.until <= Date.now()) {
      await this.close();
      return null;
    }
    if (grant.expires <= Date.now() + 5000) {
      const current = Date.now();
      const tokens = await tokenGrant(core, new URLSearchParams({
        grant_type: 'refresh_token', client_id: grant.client, refresh_token: grant.tokens.refresh_token
      }));
      if (!tokens) {
        await this.close();
        return null;
      }
      grant.tokens = tokens;
      grant.expires = current + tokens.expires_in * 1000;
      // A concurrent sign-out must win over the refresh.
      const saved = await this.ctx.storage.transaction(async (txn) => {
        if (!await txn.get('grant')) return false;
        await txn.put('grant', grant);
        return true;
      });
      if (!saved) return null;
    }
    const identity = await accountSession(core, grant.tokens.access_token);
    if (!identity || identity.sub !== grant.sub) {
      await this.close();
      return null;
    }
    return await this.ctx.storage.get('grant') ? identity : null;
  }

  async close() {
    await this.ctx.storage.deleteAll();
  }

  async alarm() {
    await this.close();
  }
}
