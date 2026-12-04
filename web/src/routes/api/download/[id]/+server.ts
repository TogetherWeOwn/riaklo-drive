import { redirect } from '@sveltejs/kit';
import { problem } from '$lib/drive';
import { activeSession, previewWorkspace } from '$lib/server/core';
import { unwrap } from '$lib/server/http';
import { validId } from '$lib/server/entry-input';
import type { RequestHandler } from './$types';

function attachment(name: string, body: BodyInit | null, size?: number) {
  const filename = encodeURIComponent(name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16));
  const headers = new Headers({
    'content-disposition': `attachment; filename*=UTF-8''${filename}`,
    'content-type': 'application/octet-stream',
    'content-security-policy': "default-src 'none'; sandbox"
  });
  if (size !== undefined) headers.set('content-length', String(size));
  return new Response(body, { headers });
}

export const GET: RequestHandler = async (event) => {
  const session = await activeSession(event);
  if (!session) return unwrap(problem('unauthorized'), event);
  const { id } = event.params;
  if (!validId(id)) unwrap(problem('missing'), event);
  const grant = event.url.searchParams.get('grant');
  if (session.mode === 'library') {
    if (!session.uploads) return unwrap(problem('unavailable'), event);
    if (grant !== null) return unwrap(problem('missing'), event);
    const file = unwrap(await session.uploads.download(id), event);
    return attachment(file.name, file.body, file.size);
  }
  if (grant === null) {
    const download = unwrap(await session.files.presignDownload(id), event);
    redirect(303, download.url);
  }
  const workspace = previewWorkspace(event);
  if (!workspace || !grant || !validId(grant)) {
    return unwrap(problem('expired'), event);
  }
  const file = unwrap(await workspace.redeemDownload(id, grant), event);
  return attachment(file.name, new Blob(file.parts));
};
