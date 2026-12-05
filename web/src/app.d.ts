import type { WorkerEnv } from '#lib/server/core.ts';

declare global {
  namespace Cloudflare {
    interface Env extends WorkerEnv {}
  }

  namespace App {
    interface Error { message: string; requestId?: string; retryFiles?: boolean }
    interface Locals { env: WorkerEnv; requestId: string; signedIn?: boolean }
  }
}

export {};
