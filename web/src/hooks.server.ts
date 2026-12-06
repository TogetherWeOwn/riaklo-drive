import { env } from 'cloudflare:workers';
import type { Handle, HandleServerError } from '@sveltejs/kit/hooks';
import { allowViewerSources } from '#lib/view.ts';

export const handle: Handle = async ({ event, resolve }) => {
  event.locals.env = env;
  event.locals.requestId = event.request.headers.get('x-request-id') ?? crypto.randomUUID();
  if (event.route.id === '/view/[id]') {
    const response = await resolve(event);
    // The viewer page loads same-origin media and PDFs that the document policy blocks elsewhere.
    const policy = response.headers.get('content-security-policy');
    if (policy) response.headers.set('content-security-policy', allowViewerSources(policy, event.locals.viewKind));
    response.headers.set('cache-control', 'private, no-store');
    return response;
  }
  if (event.route.id === '/api/download/[id]' || event.route.id === '/api/view/[id]') {
    const response = await resolve(event);
    if (!response.headers.has('etag')) response.headers.set('cache-control', 'private, no-store');
    return response;
  }
  event.setHeaders({ 'cache-control': 'private, no-store' });
  return resolve(event);
};

export const handleError: HandleServerError = ({ event, kind, error }) => {
  const requestId = event.locals.requestId ?? event.request.headers.get('x-request-id') ?? crypto.randomUUID();
  if (kind === 'app') return { requestId };
  const message = kind === 'framework' && error.status === 404
    ? 'This page could not be found.'
    : 'The request could not be completed.';
  return { message, requestId };
};
