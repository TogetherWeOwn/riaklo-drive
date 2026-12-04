import type { WorkerEnv } from '$lib/server/core';

declare global {
  namespace App {
    interface Error { message: string; requestId?: string; retryFiles?: boolean }
    interface Locals { requestId: string; signedIn?: boolean }
    interface Platform { env: WorkerEnv }
  }
}

export {};
