import { problem } from '$lib/drive';
import { activeSession } from '$lib/server/core';
import { boundedBody, reply } from '$lib/server/http';
import { validId } from '$lib/server/entry-input';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async (event) => {
  if (event.request.headers.get('origin') !== event.url.origin) return reply(problem('origin'), event);
  const session = await activeSession(event);
  if (!session) return reply(problem('unauthorized'), event);
  if (session.mode !== 'transfers') return reply(problem('unavailable'), event);
  const body = await boundedBody(event.request, 4096);
  if (!body) return reply(problem('invalid'), event);
  let input;
  try {
    input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    return reply(problem('invalid'), event);
  }
  if (!input || typeof input.id !== 'string' || !validId(input.id)) return reply(problem('invalid'), event);
  if (input.operation === 'complete') return reply(await session.files.completeUpload(input.id), event);
  if (input.operation === 'abort') return reply(await session.files.abortUpload(input.id), event);
  if (input.operation !== 'start' || typeof input.name !== 'string' || !Number.isSafeInteger(input.size) ||
      (input.parent !== null && (typeof input.parent !== 'string' || !validId(input.parent)))) {
    return reply(problem('invalid'), event);
  }
  return reply(await session.files.beginUpload({ id: input.id, parent: input.parent, name: input.name, size: input.size }), event);
};
