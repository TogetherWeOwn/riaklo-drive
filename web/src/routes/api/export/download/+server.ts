import { isDisabled } from '#lib/server/abuse.ts';
import { problem } from '#lib/drive.ts';
import { exportKey } from '#lib/server/core.ts';
import { linkKey, readGrant, verifyGrant } from '#lib/server/export-links.ts';
import { storageAttachment, unwrap } from '#lib/server/http.ts';
import { Signals } from '#lib/server/signals.ts';
import { Lifecycle } from '#lib/server/lifecycle.ts';
import { Storage } from '#lib/server/storage.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async (event) => {
  const start = Date.now();
  const secret = exportKey(event);
  const env = event.locals.env;
  if (!secret || !env?.DRIVE_LIBRARY || !env.DRIVE_STORAGE) return unwrap(problem('unavailable'), event);
  const now = Date.now();
  const grant = readGrant(event.url, now);
  if (!grant) return unwrap(problem('missing'), event);
  if (await isDisabled(env.DRIVE_LIBRARY, 'account', grant.account) ||
      await isDisabled(env.DRIVE_LIBRARY, 'file', grant.account, grant.id)) return unwrap(problem('missing'), event);
  const file = await new Lifecycle(env.DRIVE_LIBRARY, grant.account, new Signals(env.DRIVE_SIGNALS)).exportFile(grant.id, now);
  if (!file || !await verifyGrant(await linkKey(secret), grant, file.objectKey)) {
    return unwrap(problem('missing'), event);
  }
  return storageAttachment(await new Storage(env.DRIVE_STORAGE).download(file), event, start, 'export');
};
