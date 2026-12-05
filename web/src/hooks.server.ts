import { env } from 'cloudflare:workers';
import type { Handle, HandleServerError } from '@sveltejs/kit/hooks';

export const handle: Handle = async ({ event, resolve }) => {
  event.locals.env = env;
  event.locals.requestId = event.request.headers.get('x-request-id') ?? crypto.randomUUID();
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
