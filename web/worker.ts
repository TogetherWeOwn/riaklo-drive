import { purgeExpired } from './src/lib/server/lifecycle';
import { Storage } from './src/lib/server/storage';
import type { WorkerEnv } from './src/lib/server/core';
import { reportProblemHref } from './src/lib/support';
import errorPage from './src/error.html';
// The Cloudflare adapter generates this module during the SvelteKit build.
// @ts-expect-error Generated JavaScript module has no declaration file.
import app from './.svelte-kit/cloudflare-tmp/sveltekit.js';
export { TransferUpload } from './src/lib/server/transfer-upload';
export { PreviewWorkspace } from './src/lib/server/preview-workspace';

export default {
  async scheduled(event, env) {
    if (env.DRIVE_LIFECYCLE_ENABLED !== 'true') return;
    if (!env.DRIVE_LIBRARY || !env.DRIVE_STORAGE || !env.DRIVE_UPLOADS) throw new Error('Retention bindings unavailable');
    const { processed, failures } = await purgeExpired(env.DRIVE_LIBRARY, new Storage(env.DRIVE_STORAGE),
      env.DRIVE_UPLOADS, event.scheduledTime);
    console.log({ event: 'drive_retention_sweep', processed, failures });
    if (failures) throw new Error('Retention sweep will retry failed deletions');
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
      response = new Response(errorPage, {
        status: 500, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'private, no-store' }
      });
    }
    const contentType = response.headers.get('content-type');
    if (response.status >= 400 && (!contentType || contentType.startsWith('text/plain')) &&
        request.headers.get('accept')?.includes('text/html')) {
      const errorHeaders = new Headers(response.headers);
      errorHeaders.set('content-type', 'text/html; charset=utf-8');
      errorHeaders.set('cache-control', 'private, no-store');
      errorHeaders.delete('content-length');
      response = new Response(errorPage, { status: response.status, headers: errorHeaders });
    }
    response.headers.set('x-request-id', requestId);
    response.headers.set('referrer-policy', 'no-referrer');
    response.headers.set('x-content-type-options', 'nosniff');
    if (!response.headers.get('content-type')?.startsWith('text/html')) return response;

    const rewrite = new HTMLRewriter()
      .on('[data-request-id]', {
        element(element) { element.setInnerContent(requestId); }
      })
      .on('[data-report-problem]', {
        element(element) { element.setAttribute('href', reportProblemHref(requestId)); }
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
