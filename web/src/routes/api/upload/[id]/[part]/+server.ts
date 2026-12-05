import { problem } from '#lib/drive.ts';
import { activeSession } from '#lib/server/core.ts';
import { boundedBody, reply } from '#lib/server/http.ts';
import { driveReadOnly } from '#lib/server/release-controls.ts';
import { validId } from '#lib/server/entry-input.ts';
import { PART_BYTES } from '#lib/transfer-limits.ts';
import { PREVIEW_PART_BYTES } from '#lib/server/preview-files.ts';
import type { RequestHandler } from './$types';

export const PUT: RequestHandler = async (event) => {
  if (event.request.headers.get('origin') !== event.url.origin) return reply(problem('origin'), event);
  const session = await activeSession(event);
  if (!session) return reply(problem('unauthorized'), event);
  if (driveReadOnly(event, session.paid)) return reply(problem('readOnly'), event);
  if (!session.uploads) return reply(problem('unavailable'), event);
  if (session.mode === 'library' && await session.lifecycle?.state()) return reply(problem('accountClosed'), event);
  const { id, part } = event.params;
  if (!validId(id) || !/^[1-9]\d{0,3}$/.test(part)) return reply(problem('invalid'), event);
  const bytes = await boundedBody(event.request, session.mode === 'library' ? PART_BYTES : PREVIEW_PART_BYTES);
  if (!bytes) return reply(problem('tooLarge'), event);
  return reply(await session.uploads.putPart(id, Number(part), bytes), event);
};
