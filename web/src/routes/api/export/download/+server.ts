import { problem } from '$lib/drive';
import { exportKey } from '$lib/server/core';
import { linkKey, readGrant, verifyGrant } from '$lib/server/export-links';
import { attachment, unwrap } from '$lib/server/http';
import { Lifecycle } from '$lib/server/lifecycle';
import { Storage } from '$lib/server/storage';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async (event) => {
  const secret = exportKey(event);
  const env = event.platform?.env;
  if (!secret || !env?.DRIVE_LIBRARY || !env.DRIVE_STORAGE) return unwrap(problem('unavailable'), event);
  const now = Date.now();
  const grant = readGrant(event.url, now);
  if (!grant) return unwrap(problem('missing'), event);
  const file = await new Lifecycle(env.DRIVE_LIBRARY, grant.account).exportFile(grant.id, now);
  if (!file || !await verifyGrant(await linkKey(secret), grant, file.objectKey)) {
    return unwrap(problem('missing'), event);
  }
  const value = unwrap(await new Storage(env.DRIVE_STORAGE).download(file), event);
  return attachment(value.name, value.body, value.size);
};
