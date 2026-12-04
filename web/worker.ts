import { WorkerEntrypoint } from 'cloudflare:workers';
import { routeLabel, Signals } from './src/lib/server/signals';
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

type RequestError = { requestId: string; route: string; status: number; duration_ms: number };

export class RequestLog extends WorkerEntrypoint {
  write(fields: RequestError) {
    console.log({ event: 'drive_request_error', ...fields });
  }
}

export default {
  async scheduled(event, env) {
    const signals = new Signals(env.DRIVE_SIGNALS);
    if (env.DRIVE_LIFECYCLE_ENABLED === 'true') {
      const log = { event: 'drive_retention_sweep', requestId: crypto.randomUUID(), scheduledTime: event.scheduledTime };
      const failure = `Retention sweep failed (${log.requestId})`;
      if (!env.DRIVE_LIBRARY || !env.DRIVE_STORAGE || !env.DRIVE_UPLOADS) {
        console.error({ ...log, error: 'bindings_unavailable' });
        throw new Error(failure);
      }
      const summary = await purgeExpired(env.DRIVE_LIBRARY, new Storage(env.DRIVE_STORAGE),
        env.DRIVE_UPLOADS, event.scheduledTime, signals).catch((error: unknown) => {
        console.error({ ...log, error: 'sweep_failed', errorType: error instanceof Error ? error.name : 'unknown' });
        throw new Error(failure);
      });
      if (summary.failures) {
        console.error({ ...log, ...summary });
        throw new Error(failure);
      }
      console.log({ ...log, ...summary });
    }
    if (!env.DRIVE_SIGNALS || !env.DRIVE_LIBRARY) return;
    const result = await env.DRIVE_LIBRARY.prepare(`
      SELECT coalesce(sum(size), 0) AS bytes FROM drive_entries
      WHERE object_key IS NOT NULL AND pending_size IS NULL
    `).all<{ bytes: number }>();
    signals.d1(result.meta);
    signals.stored(result.results[0].bytes);
  },

  async fetch(request, env, ctx) {
    const start = Date.now();
    const requestId = crypto.randomUUID();
    const headers = new Headers(request.headers);
    headers.set('x-request-id', requestId);
    headers.set('cache-control', 'no-cache');
    let response: Response;
    try {
      const resolved: Response = await app.fetch(new Request(request, { headers }), env, ctx);
      response = new Response(resolved.body, resolved);
    } catch {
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
    const route = routeLabel(request);
    const status = response.status;
    const duration = Date.now() - start;
    const signedIn = response.headers.get('x-drive-signed-in') === 'true';
    response.headers.delete('x-drive-signed-in');
    new Signals(env.DRIVE_SIGNALS).request(route, signedIn, status, duration);
    if (status >= 400) {
      // Loopback logs keep the inbound URL out of the structured log metadata.
      const log = ctx.exports?.RequestLog as unknown as Service<RequestLog>;
      if (log) ctx.waitUntil(log.write({ requestId, route, status, duration_ms: duration }).catch(() => {}));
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
