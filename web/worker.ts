import { WorkerEntrypoint } from 'cloudflare:workers';
import { Abuse } from './src/lib/server/abuse';
import { routeLabel, Signals } from './src/lib/server/signals';
import { purgeExpired } from './src/lib/server/lifecycle';
import { receiveCoreClosures } from './src/lib/server/core-closures';
import { Storage } from './src/lib/server/storage';
import type { WorkerEnv } from './src/lib/server/core';
import { reportProblemHref } from './src/lib/support';
import errorPage from './src/error.html';
// The Cloudflare adapter generates this module during the SvelteKit build.
// @ts-expect-error Generated JavaScript module has no declaration file.
import app from './.svelte-kit/cloudflare-tmp/sveltekit.js';
export { CoreSession } from './src/lib/server/core-session';
export { TransferUpload } from './src/lib/server/transfer-upload';
export { PreviewWorkspace } from './src/lib/server/preview-workspace';

type RequestError = { requestId: string; route: string; status: number; duration_ms: number };

export class RequestLog extends WorkerEntrypoint {
  write(fields: RequestError) {
    console.log({ event: 'drive_request_error', ...fields });
  }
}

function requestFailure(title: string, status: number) {
  const response = new Response(errorPage, {
    status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'private, no-store' }
  });
  return new HTMLRewriter().on('[data-error-title]', {
    element(element) { element.setInnerContent(title); }
  }).transform(response);
}

async function notifyAbuse(env: WorkerEnv, now: number) {
  const notifyUrl = env.DRIVE_ABUSE_NOTIFY_URL;
  const notifyKey = env.DRIVE_ABUSE_NOTIFY_KEY;
  if (!env.DRIVE_LIBRARY || !notifyUrl || !notifyKey) throw new Error('Abuse notification bindings unavailable');
  const url = new URL(notifyUrl);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('Invalid abuse notification destination');
  }
  await new Abuse(env.DRIVE_LIBRARY).notify(url, notifyKey, now);
}

export default {
  async scheduled(event, env, ctx) {
    if (env.DRIVE_ABUSE_ENABLED === 'true') ctx.waitUntil(notifyAbuse(env, event.scheduledTime));
    const signals = new Signals(env.DRIVE_SIGNALS);
    if (env.DRIVE_LIFECYCLE_ENABLED === 'true') {
      const log = { event: 'drive_retention_sweep', requestId: crypto.randomUUID(), scheduledTime: event.scheduledTime };
      const failure = `Retention sweep failed (${log.requestId})`;
      const { DRIVE_LIBRARY: db, DRIVE_STORAGE: storage, DRIVE_UPLOADS: uploads } = env;
      if (!db || !storage || !uploads) {
        console.error({ ...log, error: 'bindings_unavailable' });
        throw new Error(failure);
      }
      const [summary, closures] = await (async () => {
        const closures = await receiveCoreClosures(env, db, signals).catch(() => {
          console.error({ ...log, error: 'closure_poll_failed' });
          return false as const;
        });
        const summary = await purgeExpired(db, new Storage(storage), uploads, event.scheduledTime, signals);
        if (closures) await closures();
        return [summary, closures] as const;
      })().catch(() => {
        console.error({ ...log, error: 'sweep_failed' });
        throw new Error(failure);
      });
      if (summary.failures || closures === false) {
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
    const url = new URL(request.url);
    let pathname = url.pathname;
    try {
      pathname = decodeURI(pathname);
    } catch {
      // SvelteKit handles malformed paths.
    }
    const publicShare = pathname === '/share' || pathname.startsWith('/share/');
    let response: Response;
    try {
      if (publicShare && request.method === 'POST' && request.headers.get('origin') !== url.origin) {
        response = requestFailure('Report could not be submitted', 403);
      } else {
        const resolved: Response = await app.fetch(new Request(request, { headers }), env, ctx);
        response = new Response(resolved.body, resolved);
      }
    } catch {
      response = requestFailure('Request failed', 500);
    }
    const originalType = response.headers.get('content-type');
    if (response.status >= 400 && (!originalType || originalType.startsWith('text/plain')) &&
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
      response.headers.set('cache-control', 'private, no-store');
      // Loopback logs keep the inbound URL out of the structured log metadata.
      const log = ctx.exports?.RequestLog as unknown as Service<RequestLog>;
      if (log) ctx.waitUntil(log.write({ requestId, route, status, duration_ms: duration }).catch(() => {}));
    }
    // A failed bearer exchange must also remove the key before rendering HTML.
    if (publicShare && url.searchParams.has('key') && response.headers.get('content-type')?.startsWith('text/html')) {
      await response.body?.cancel();
      response = new Response(null, { status: 303, headers: { location: url.pathname } });
    }
    response.headers.set('x-request-id', requestId);
    if (env.GIT_SHA) response.headers.set('x-app-revision', env.GIT_SHA);
    // Native sign-in forms need their same-origin Origin header.
    response.headers.set('referrer-policy', pathname === '/' ? 'same-origin' : 'no-referrer');
    response.headers.set('x-content-type-options', 'nosniff');
    if (publicShare) response.headers.set('x-robots-tag', 'noindex, nofollow');
    if (pathname.startsWith('/auth/') || publicShare || pathname === '/links' || pathname.startsWith('/sharing/') || pathname === '/api/operator/abuse') {
      response.headers.set('cache-control', 'private, no-store');
    }
    if (!response.body) return response;
    const contentType = response.headers.get('content-type');
    if (pathname === '/links' && status >= 400 && contentType?.startsWith('text/plain')) {
      // SvelteKit can reject a form before the request hook has run.
      const message = (await response.text()) + '\nRequest ID ' + requestId;
      response.headers.delete('content-length');
      return new Response(message, response);
    }
    if (pathname === '/links' && response.status === 403 && contentType?.startsWith('application/json')) {
      const body = await response.json<{ message: string; requestId?: string }>();
      response.headers.delete('content-length');
      return Response.json({ ...body, requestId }, response);
    }
    if (!contentType?.startsWith('text/html')) return response;

    response.headers.delete('etag');
    const rewrite = new HTMLRewriter()
      .on('[data-request-id]', {
        element(element) { element.setInnerContent(requestId); }
      })
      .on('[data-report-problem]', {
        element(element) { element.setAttribute('href', reportProblemHref(requestId)); }
      });
    if (publicShare) {
      rewrite.on('head', {
        element(element) { element.append('<meta name="robots" content="noindex, nofollow">', { html: true }); }
      });
    }
    const token = env.CF_WEB_ANALYTICS_TOKEN;
    if (token && /^[a-f\d]{32}$/i.test(token)) {
      rewrite.on('body', {
        element(element) {
          element.append(`<script defer fetchpriority="low" src="https://static.cloudflareinsights.com/beacon.min.js" data-cf-beacon='{"token":"${token}"}'></script>`, { html: true });
        }
      });
    }
    return rewrite.transform(response);
  }
} satisfies ExportedHandler<WorkerEnv>;
