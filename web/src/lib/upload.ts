import type { Entry, FolderId, Problem, Upload } from './drive';

export type UploadAttempt = {
  file: File;
  parent: FolderId;
  id: string;
  ticket?: Upload;
  sent: number;
};

export class UploadError extends Error {
  requestId: string | null;
  problem?: Problem;
  status: number;

  constructor(message: string, requestId: string | null, status: number, problem?: Problem) {
    super(message);
    this.requestId = requestId;
    this.status = status;
    this.problem = problem;
  }
}

async function send<T>(url: string, request: RequestInit, fetcher: typeof fetch): Promise<T> {
  const response = await fetcher(url, request);
  if (!response.ok) {
    const body = await response.json<{ message?: string; requestId?: string; problem?: Problem }>().catch(() => null);
    throw new UploadError(
      body?.message ?? 'The upload request failed.',
      body?.requestId ?? response.headers.get('x-request-id'),
      response.status,
      body?.problem
    );
  }
  return response.json();
}

function command<T>(body: object, fetcher: typeof fetch) {
  return send<T>('/api/upload', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  }, fetcher);
}

export async function uploadFile(attempt: UploadAttempt, onProgress: (sent: number) => void, fetcher = fetch) {
  const { file, id, parent } = attempt;
  attempt.ticket ??= await command<Upload>({ operation: 'start', id, parent, name: file.name, size: file.size }, fetcher);
  const { id: uploadId, partBytes } = attempt.ticket;
  while (attempt.sent < file.size) {
    const part = Math.floor(attempt.sent / partBytes) + 1;
    const end = Math.min(file.size, attempt.sent + partBytes);
    await send(`/api/upload/${uploadId}/${part}`, {
      method: 'PUT',
      body: file.slice(attempt.sent, end)
    }, fetcher);
    attempt.sent = end;
    onProgress(end);
  }
  return command<Entry>({ operation: 'complete', id: uploadId }, fetcher);
}

export function cancelUpload(attempt: UploadAttempt, fetcher = fetch) {
  return command<null>({ operation: 'abort', id: attempt.ticket?.id ?? attempt.id }, fetcher);
}
