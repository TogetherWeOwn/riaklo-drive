import { json } from '@sveltejs/kit';
import { problem } from '#lib/drive.ts';
import { activeSession, exportKey } from '#lib/server/core.ts';
import { validId } from '#lib/server/entry-input.ts';
import { exportLink, linkKey } from '#lib/server/export-links.ts';
import { unwrap } from '#lib/server/http.ts';
import { trashCutoff } from '#lib/server/lifecycle.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async (event) => {
  const session = await activeSession(event);
  if (!session) return unwrap(problem('unauthorized'), event);
  if (session.paid && !session.paid.canExport) return unwrap(problem('exportUnavailable'), event);
  const secret = exportKey(event);
  if (session.mode !== 'library' || !session.lifecycle || !secret) return unwrap(problem('unavailable'), event);
  const after = event.url.searchParams.get('after') ?? '';
  if (after && !validId(after)) return unwrap(problem('invalid'), event);
  const [closure, key] = await Promise.all([session.lifecycle.state(), linkKey(secret)]);
  const now = Date.now();
  if (closure && closure.deleteAfter <= now) return unwrap(problem('expired'), event);
  const page = await session.lifecycle.manifest(after, trashCutoff(now, closure?.deleteAfter));
  const entries = await Promise.all(page.entries.map(async ({ objectKey, ...entry }) => ({
    ...entry,
    download: objectKey
      ? await exportLink(key, session.member.accountId, entry.id, objectKey, now, closure?.deleteAfter)
      : null
  })));
  return json({ version: 1, origin: event.url.origin, entries, next: page.next ? '/api/export?after=' + page.next : null }, {
    headers: { 'content-disposition': 'attachment; filename="drive-export.json"' }
  });
};
