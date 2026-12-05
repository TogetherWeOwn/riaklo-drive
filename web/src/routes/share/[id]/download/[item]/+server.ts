import { problem } from '#lib/drive.ts';
import { validId } from '#lib/server/entry-input.ts';
import { attachment, unwrap } from '#lib/server/http.ts';
import { shareAccess } from '#lib/server/share-request.ts';
import { Storage } from '#lib/server/storage.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async (event) => {
  const { shares, link, storage } = await shareAccess(event);
  const { item } = event.params;
  if (!validId(item)) return unwrap(problem('shareMissing'), event);
  const target = await shares.download(link, item, Date.now());
  if (!target) return unwrap(problem('shareMissing'), event);
  const file = unwrap(await new Storage(storage).download(target), event);
  // A disable or move that happened while S3 was opening the object wins.
  const current = await shares.download(link, item, Date.now());
  if (current?.objectKey !== target.objectKey) {
    await file.body?.cancel();
    return unwrap(problem('shareMissing'), event);
  }
  return attachment(current.name, file.body, file.size);
};
