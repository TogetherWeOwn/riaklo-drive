import { redirect } from '@sveltejs/kit';
import { problem } from '$lib/drive';
import { activeSession, previewWorkspace } from '$lib/server/core';
import { unwrap } from '$lib/server/http';
import { validId } from '$lib/server/preview-files';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async (event) => {
  const session = await activeSession(event);
  if (!session) unwrap(problem('unauthorized'), event);
  const { id } = event.params;
  if (!validId(id)) unwrap(problem('missing'), event);
  const grant = event.url.searchParams.get('grant');
  if (grant === null && session) {
    const download = unwrap(await session.files.presignDownload(id), event);
    redirect(303, download.url);
  }
  const workspace = previewWorkspace(event);
  if (!workspace || !grant || !validId(grant)) {
    return unwrap(problem('expired'), event);
  }
  const file = unwrap(await workspace.redeemDownload(id, grant), event);
  const filename = encodeURIComponent(file.name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16));
  return new Response(new Blob(file.parts), {
    headers: {
      'content-disposition': `attachment; filename*=UTF-8''${filename}`,
      'content-type': 'application/octet-stream',
      'content-security-policy': "default-src 'none'; sandbox"
    }
  });
};
