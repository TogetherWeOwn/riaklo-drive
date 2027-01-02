import { WorkerEntrypoint } from 'cloudflare:workers';
import { secureResponse } from 'suite-web-shell/edge-security';
import { cleanSupportUrl } from 'suite-web-shell/support-navigation';
import { Abuse } from './src/lib/server/abuse';
import { routeLabel, Signals } from './src/lib/server/signals';
import { purgeExpired } from './src/lib/server/lifecycle';
import { receiveCoreClosures } from './src/lib/server/core-closures';
import { purgeModerationAndInvitations, purgeSupportRecords } from './src/lib/server/retention';
import { Storage } from './src/lib/server/storage';
import { stripeCheckoutOrigin } from './src/lib/server/paid-pilot';
import type { WorkerEnv } from './src/lib/server/core';
import { sealInlineView } from './src/lib/view';
import errorPage from './src/error.html';
// The Cloudflare adapter generates this module during the SvelteKit build.
// @ts-expect-error Generated JavaScript module has no declaration file.
import app from './.svelte-kit/cloudflare/worker/index.js';
export { CoreSession } from './src/lib/server/core-session';
export { TransferUpload } from './src/lib/server/transfer-upload';
export { PreviewWorkspace } from './src/lib/server/preview-workspace';
export { MailSave } from './src/lib/server/mail-save';

type RequestError = { requestId: string; route: string; status: number; duration_ms: number };

export class RequestLog extends WorkerEntrypoint {
  write(fields: RequestError) {
    console.log({ event: 'drive_request_error', ...fields });
  }
}

function requestFailure(title: string, status: number, headers = new Headers()) {
  headers.set('content-type', 'text/html; charset=utf-8');
  headers.set('cache-control', 'private, no-store');
  headers.delete('content-length');
  const response = new Response(errorPage, { status, headers });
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
  const abuse = new Abuse(env.DRIVE_LIBRARY);
  await abuse.notify(url, notifyKey, now);
  if (env.DRIVE_MEMBER_NOTICE_URL && env.DRIVE_MEMBER_NOTICE_KEY) {
    const noticeUrl = new URL(env.DRIVE_MEMBER_NOTICE_URL);
    if (noticeUrl.protocol !== 'https:' || noticeUrl.username || noticeUrl.password || noticeUrl.search || noticeUrl.hash) {
      throw new Error('Invalid member notice destination');
    }
    await abuse.notifyMembers(noticeUrl, env.DRIVE_MEMBER_NOTICE_KEY, now);
  }
}

async function purgeRecords(env: WorkerEnv, scheduledTime: number) {
  const log = { event: 'drive_record_retention', requestId: crypto.randomUUID(), scheduledTime };
  try {
    const [supportDeleted, library] = await Promise.all([
      env.SUPPORT_DB && purgeSupportRecords(env.SUPPORT_DB, scheduledTime),
      env.DRIVE_LIBRARY && purgeModerationAndInvitations(env.DRIVE_LIBRARY, scheduledTime)
    ]);
    if (library || supportDeleted !== undefined) console.log({ ...log, ...library, supportDeleted });
  } catch {
    console.error({ ...log, error: 'record_purge_failed' });
    throw new Error(`Record retention failed (${log.requestId})`);
  }
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(purgeRecords(env, event.scheduledTime));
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
        const closures = await receiveCoreClosures(env, db, signals, event.scheduledTime).catch(() => {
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
      SELECT coalesce(sum(size), 0) AS bytes FROM (
        SELECT max(size) AS size FROM drive_entries
        WHERE object_key IS NOT NULL AND pending_size IS NULL GROUP BY object_key
      )
    `).all<{ bytes: number }>();
    signals.d1(result.meta);
    signals.stored(result.results[0].bytes);
  },

  async fetch(request, env, ctx) {
    const start = Date.now();
    const requestId = crypto.randomUUID();
    const cleanup = cleanSupportUrl(request, requestId);
    const headers = new Headers(request.headers);
    headers.set('x-request-id', requestId);
    headers.set('cache-control', 'no-cache');
    const url = new URL(request.url);
    // A page that sends no-referrer posts its native forms with `Origin: null`.
    // Page script cannot set Sec-Fetch-Site, so same-origin still proves the form is ours.
    if (headers.get('origin') === 'null' && headers.get('sec-fetch-site') === 'same-origin') headers.set('origin', url.origin);
    let pathname = url.pathname;
    try {
      pathname = decodeURI(pathname);
    } catch {
      // SvelteKit handles malformed paths.
    }
    const publicShare = pathname === '/share' || pathname.startsWith('/share/');
    let response: Response;
    try {
      if (cleanup) {
        response = cleanup;
      } else if (publicShare && request.method === 'POST' && headers.get('origin') !== url.origin) {
        response = requestFailure('Report could not be submitted', 403);
      } else {
        const resolved: Response = await app.fetch(new Request(request, { headers }), env);
        response = new Response(resolved.body, resolved);
      }
    } catch {
      response = request.headers.get('accept')?.includes('application/json')
        ? Response.json({ message: 'Request failed' }, { status: 500 })
        : requestFailure('Request failed', 500);
    }
    const originalType = response.headers.get('content-type');
    if (!cleanup && response.status >= 400 && (!originalType || originalType.startsWith('text/plain')) &&
        request.headers.get('accept')?.includes('text/html')) {
      await response.body?.cancel();
      response = requestFailure('Request failed', response.status, new Headers(response.headers));
    }
    const route = routeLabel(request);
    const status = response.status;
    const duration = Date.now() - start;
    const signedIn = response.headers.get('x-drive-signed-in') === 'true';
    response.headers.delete('x-drive-signed-in');
    new Signals(env.DRIVE_SIGNALS).request(route, signedIn, status, duration);
    if (status >= 400) {
      if (!cleanup) response.headers.set('cache-control', 'private, no-store');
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
    // Native forms work under either policy, so a new page needs no entry here.
    response.headers.set('referrer-policy', ['/', '/data', '/search'].includes(pathname) ? 'same-origin' : 'no-referrer');
    if (publicShare) response.headers.set('x-robots-tag', 'noindex, nofollow');
    if (pathname.startsWith('/auth/') || publicShare || pathname === '/links' || pathname.startsWith('/sharing/') || pathname.startsWith('/api/operator/')) {
      response.headers.set('cache-control', 'private, no-store');
    }
    const formRedirectOrigins = [];
    if (pathname === '/' && env.DRIVE_CORE_SSO_ENABLED === 'true' && env.DRIVE_CORE_ISSUER) {
      formRedirectOrigins.push(env.DRIVE_CORE_ISSUER);
    }
    if (pathname === '/' && env.DRIVE_PAID_PILOT_ENABLED === 'true') {
      formRedirectOrigins.push(stripeCheckoutOrigin);
    }
    const nonce = secureResponse(response.headers, formRedirectOrigins);
    // An allow-listed inline file gets its own sealed policy in place of the download lock.
    if (pathname.startsWith('/api/view/') && (status === 200 || status === 206 || status === 304)) sealInlineView(response.headers);
    if (cleanup || request.method === 'HEAD') return response;
    const contentType = response.headers.get('content-type')?.split(';', 1)[0].toLowerCase();
    if (response.status >= 400 && (contentType === 'application/json' || contentType?.endsWith('+json'))) {
      // SvelteKit can reject a request before the request hook has run.
      const body = await response.json<unknown>().catch(() => ({ message: 'Request failed' }));
      const fields = body && typeof body === 'object' && !Array.isArray(body) ? body : { error: body };
      response.headers.delete('content-length');
      response.headers.delete('etag');
      return Response.json({ ...fields, requestId }, response);
    }
    if (response.status >= 400 && (!contentType || contentType === 'text/plain')) {
      const message = (await response.text()) || 'Request failed';
      response.headers.delete('content-length');
      response.headers.delete('etag');
      return new Response(message + '\nRequest ID ' + requestId, response);
    }
    if (!response.body || contentType !== 'text/html') return response;

    response.headers.delete('content-length');
    let hasReference = false;
    const rewrite = new HTMLRewriter()
      .on('[data-request-id]', {
        element(element) {
          hasReference = true;
          element.setInnerContent(requestId);
        }
      })
      .on('[data-request-reference]', {
        element() { hasReference = true; }
      });
    if (response.status >= 400) {
      rewrite.on('body', {
        element(element) {
          element.onEndTag((tag) => {
            if (!hasReference) tag.before(`<p>Request ID <code data-request-id>${requestId}</code></p>`, { html: true });
          });
        }
      });
    }
    if (publicShare) {
      rewrite.on('head', {
        element(element) { element.append('<meta name="robots" content="noindex, nofollow">', { html: true }); }
      });
    }
    const token = env.CF_WEB_ANALYTICS_TOKEN;
    if (token && /^[a-f\d]{32}$/i.test(token)) {
      rewrite.on('body', {
        element(element) {
          element.append(`<script nonce="${nonce}" defer fetchpriority="low" src="https://static.cloudflareinsights.com/beacon.min.js" data-cf-beacon='{"token":"${token}"}'></script>`, { html: true });
        }
      });
    }
    return rewrite.transform(response);
  }
} satisfies ExportedHandler<WorkerEnv>;
