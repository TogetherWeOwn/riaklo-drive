import { problem } from '#lib/drive.ts';
import { activeSession } from '#lib/server/core.ts';
import { boundedBody, reply } from '#lib/server/http.ts';
import { driveReadOnly } from '#lib/server/release-controls.ts';
import { validId } from '#lib/server/entry-input.ts';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async (event) => {
  if (event.request.headers.get('origin') !== event.url.origin) return reply(problem('origin'), event);
  const session = await activeSession(event);
  if (!session) return reply(problem('unauthorized'), event);
  if (driveReadOnly(event, session.paid)) return reply(problem('readOnly'), event);
  if (!session.uploads) return reply(problem('unavailable'), event);
  const body = await boundedBody(event.request, 4096);
  if (!body) return reply(problem('invalid'), event);
  let input;
  try {
    input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    return reply(problem('invalid'), event);
  }
  if (!input || typeof input.id !== 'string' || !validId(input.id)) return reply(problem('invalid'), event);
  if (input.operation === 'abort') return reply(await session.uploads.abortUpload(input.id), event);
  if (session.mode === 'library' && await session.lifecycle?.state()) return reply(problem('accountClosed'), event);
  if (input.operation === 'complete') return reply(await session.uploads.completeUpload(input.id), event);
  if (input.operation !== 'start' || typeof input.name !== 'string' || !Number.isSafeInteger(input.size) ||
      (input.parent !== null && (typeof input.parent !== 'string' || !validId(input.parent)))) {
    return reply(problem('invalid'), event);
  }
  const result = await session.uploads.beginUpload({ id: input.id, parent: input.parent, name: input.name, size: input.size });
  if (!result.ok || session.mode !== 'library') return reply(result, event);
  // Refresh storage in the start reply without reloading the page that owns the File.
  const quota = await session.uploads.quota();
  return reply({ ok: true, value: { ...result.value, ...(quota?.ok ? { quota: quota.value } : {}) } }, event);
};
