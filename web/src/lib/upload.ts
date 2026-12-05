import { problems, type Entry, type FolderId, type Problem, type Upload } from './drive.ts';
import { partDigest } from './part-digest.ts';

export type UploadAttempt = {
  file: File;
  parent: FolderId;
  id: string;
  ticket?: Upload;
  sent: number;
};

export type UploadStep = 'prepare' | 'verify' | 'transfer' | 'finish' | 'discard';

export class UploadError extends Error {
  readonly step: UploadStep;
  readonly requestId: string | null;
  readonly status: number;
  readonly problem?: Problem;

  constructor(step: UploadStep, message: string, requestId: string | null, status: number, problem?: Problem) {
    super(message);
    this.step = step;
    this.requestId = requestId;
    this.status = status;
    this.problem = problem;
  }
}

async function send<T>(step: UploadStep, url: string, request: RequestInit, fetcher: typeof fetch): Promise<T> {
  const signal = step === 'transfer' ? undefined : AbortSignal.timeout(30_000);
  const response = await fetcher(url, { ...request, signal }).catch(() => {
    throw new UploadError(step, signal?.aborted ? 'The request timed out.' : 'Check your connection.', null, 0);
  });
  const requestId = response.headers.get('x-request-id');
  if (!response.ok) {
    const body = await response.json<{ message?: string; requestId?: string; problem?: Problem }>().catch(() => null);
    throw new UploadError(
      step, body?.message ?? 'The upload request failed.',
      body?.requestId ?? requestId, response.status, body?.problem
    );
  }
  return response.json<T>().catch(() => {
    throw new UploadError(step, 'The upload reply could not be read.', requestId, 502);
  });
}

function command<T>(step: UploadStep, body: object, fetcher: typeof fetch) {
  return send<T>(step, '/api/upload', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  }, fetcher);
}

export async function uploadFile(attempt: UploadAttempt, onProgress: (sent: number) => void, fetcher = fetch) {
  const { file, id, parent } = attempt;
  if (!attempt.ticket) {
    const ticket = await command<Upload>('prepare', { operation: 'start', id, parent, name: file.name, size: file.size }, fetcher);
    if (ticket.completed) return ticket.completed;
    let verified = 0;
    for (const digest of ticket.acceptedPartDigests ?? []) {
      const end = Math.min(file.size, verified + ticket.partBytes);
      const actual = await file.slice(verified, end).arrayBuffer().then(partDigest).catch(() => {
        throw new UploadError('verify', 'The selected file could not be read. Choose the file again.', null, 422);
      });
      if (actual !== digest) {
        const [status, message] = problems.partMismatch;
        throw new UploadError('verify', message, null, status, 'partMismatch');
      }
      verified = end;
    }
    attempt.ticket = ticket;
    attempt.sent = verified;
    onProgress(verified);
  }
  const { id: uploadId, partBytes } = attempt.ticket;
  while (attempt.sent < file.size) {
    const part = Math.floor(attempt.sent / partBytes) + 1;
    const end = Math.min(file.size, attempt.sent + partBytes);
    await send('transfer', `/api/upload/${uploadId}/${part}`, {
      method: 'PUT',
      body: file.slice(attempt.sent, end)
    }, fetcher);
    attempt.sent = end;
    onProgress(end);
  }
  return command<Entry>('finish', { operation: 'complete', id: uploadId }, fetcher);
}

export function cancelUpload(attempt: UploadAttempt, fetcher = fetch) {
  return command<null>('discard', { operation: 'abort', id: attempt.ticket?.id ?? attempt.id }, fetcher);
}
