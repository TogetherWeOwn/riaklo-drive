import { problem } from '$lib/drive';
import { storageAttachment, unwrap } from '$lib/server/http';
import { shareAccess } from '$lib/server/share-access';
import { Storage } from '$lib/server/storage';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async (event) => {
  const start = Date.now();
  const service = event.platform?.env.DRIVE_STORAGE;
  if (!service) return unwrap(problem('missing'), event);
  const { file, abuse, id, hash } = await shareAccess(event);
  const download = await new Storage(service).download(file);
  if (download.ok && !await abuse.file(id, hash)) {
    await download.value.body?.cancel();
    return unwrap(problem('missing'), event);
  }
  return storageAttachment(download, event, start, 'file');
};
