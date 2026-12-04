import type { WorkerEnv } from '$lib/server/core';

declare global {
  namespace App {
    interface Error { message: string; requestId?: string }
    interface Locals { requestId: string }
    interface Platform { env: WorkerEnv }
  }
}

export {};
