import type { Handle, HandleServerError } from '@sveltejs/kit';

export const handle: Handle = async ({ event, resolve }) => {
  event.locals.requestId = event.request.headers.get('x-request-id') ?? crypto.randomUUID();
  event.setHeaders({ 'cache-control': 'private, no-store' });
  return resolve(event);
};

export const handleError: HandleServerError = ({ event, status }) => {
  const requestId = event.locals.requestId ?? event.request.headers.get('x-request-id') ?? crypto.randomUUID();
  return { message: status === 404 ? 'This page could not be found.' : 'The request could not be completed.', requestId };
};
