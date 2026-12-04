import { purgeExpired } from './src/lib/server/lifecycle';
import { Storage } from './src/lib/server/storage';
import type { WorkerEnv } from './src/lib/server/core';
// The Cloudflare adapter generates this module during the SvelteKit build.
// @ts-expect-error Generated JavaScript module has no declaration file.
import app from './.svelte-kit/cloudflare-tmp/sveltekit.js';
export { TransferUpload } from './src/lib/server/transfer-upload';
export { PreviewWorkspace } from './src/lib/server/preview-workspace';

export default {
  async scheduled(event, env) {
    if (env.DRIVE_LIFECYCLE_ENABLED !== 'true') return;
    const log = { event: 'drive_retention_sweep', requestId: crypto.randomUUID(), scheduledTime: event.scheduledTime };
    try {
      if (!env.DRIVE_LIBRARY || !env.DRIVE_STORAGE || !env.DRIVE_UPLOADS) throw new Error('Retention bindings unavailable');
      const summary = await purgeExpired(env.DRIVE_LIBRARY, new Storage(env.DRIVE_STORAGE),
        env.DRIVE_UPLOADS, event.scheduledTime);
      if (!summary.failures) {
        console.log({ ...log, ...summary });
        return;
      }
      console.error({ ...log, ...summary });
    } catch (error) {
      console.error({ ...log, error: 'sweep_failed', errorType: error instanceof Error ? error.name : 'unknown' });
    }
    throw new Error(`Retention sweep failed (${log.requestId})`);
  },

  async fetch(request, env, ctx) {
    const requestId = crypto.randomUUID();
    const headers = new Headers(request.headers);
    headers.set('x-request-id', requestId);
    headers.set('cache-control', 'no-cache');
    let response: Response;
    try {
      const resolved: Response = await app.fetch(new Request(request, { headers }), env, ctx);
      response = new Response(resolved.body, resolved);
    } catch {
      console.error({ event: 'drive_request_error', status: 500, requestId });
      response = new Response('<!doctype html><html lang="en"><head><title>Request failed</title></head><body><h1>Request failed</h1><p>Request ID <code data-request-id></code></p></body></html>', {
        status: 500, headers: { 'content-type': 'text/html; charset=utf-8' }
      });
    }
    response.headers.set('x-request-id', requestId);
    response.headers.set('referrer-policy', 'no-referrer');
    response.headers.set('x-content-type-options', 'nosniff');
    if (!response.headers.get('content-type')?.startsWith('text/html')) return response;

    const rewrite = new HTMLRewriter().on('[data-request-id]', {
      element(element) { element.setInnerContent(requestId); }
    });
    const token = env.CF_WEB_ANALYTICS_TOKEN;
    if (token && /^[a-f\d]{32}$/i.test(token)) {
      rewrite.on('body', {
        element(element) {
          element.append(`<script defer src="https://static.cloudflareinsights.com/beacon.min.js" data-cf-beacon='{"token":"${token}"}'></script>`, { html: true });
        }
      });
    }
    return rewrite.transform(response);
  }
} satisfies ExportedHandler<WorkerEnv>;
