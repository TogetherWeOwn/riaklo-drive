import { problem } from '$lib/drive';
import { activeSession } from '$lib/server/core';
import { boundedBody, reply } from '$lib/server/http';
import { PREVIEW_PART_BYTES, validId } from '$lib/server/preview-files';
import type { RequestHandler } from './$types';

export const PUT: RequestHandler = async (event) => {
  if (event.request.headers.get('origin') !== event.url.origin) return reply(problem('unauthorized'), event);
  const session = await activeSession(event);
  if (!session) return reply(problem('unauthorized'), event);
  const { id, part } = event.params;
  if (!validId(id) || !/^[1-9]\d{0,3}$/.test(part)) return reply(problem('invalid'), event);
  const bytes = await boundedBody(event.request, PREVIEW_PART_BYTES);
  if (!bytes) return reply(problem('tooLarge'), event);
  return reply(await session.files.putPart(id, Number(part), bytes), event);
};
