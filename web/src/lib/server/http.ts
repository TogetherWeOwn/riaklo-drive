import { error, json, type RequestEvent } from '@sveltejs/kit';
import { problems, type Problem, type Result } from '#lib/drive.ts';
import type { Viewable } from '#lib/view.ts';
import { fileHeaders } from './download.ts';
import { measuredDownload, Signals } from './signals.ts';

export function describe(problem: Problem, requestId: string) {
  const [status, message] = problems[problem];
  return { status, message, requestId };
}

export function unwrap<T>(result: Result<T>, event: RequestEvent): T {
  if (result.ok) return result.value;
  const { status, message, requestId } = describe(result.problem, event.locals.requestId);
  error(status, { message, requestId });
}

export function reply<T>(result: Result<T>, event: RequestEvent) {
  if (result.ok) return json(result.value);
  const { status, ...body } = describe(result.problem, event.locals.requestId);
  return json({ ...body, problem: result.problem }, { status });
}

export async function boundedBody(request: Request, limit: number) {
  if (!request.body || Number(request.headers.get('content-length')) > limit) return;
  const reader = request.body.getReader();
  const bytes = new Uint8Array(limit);
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return length === limit ? bytes.buffer : bytes.buffer.slice(0, length);
      if (length + value.byteLength > limit) {
        await reader.cancel();
        return;
      }
      bytes.set(value, length);
      length += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
}

export function attachment(name: string, body: BodyInit | null, size?: number, inline?: Viewable | null) {
  const headers = fileHeaders(name, inline);
  if (size !== undefined) headers.set('content-length', String(size));
  return new Response(body, { headers });
}

export function storageAttachment(
  result: Result<{ name: string; body: ReadableStream<Uint8Array> | null; size: number }>,
  event: RequestEvent, start: number, kind: 'file' | 'export', inline?: Viewable | null
) {
  const dataset = event.locals.env.DRIVE_SIGNALS;
  const signals = new Signals(dataset);
  if (!result.ok) signals.download(kind, 'error', 0, -1, Date.now() - start);
  const file = unwrap(result, event);
  if (!dataset) return attachment(file.name, file.body, file.size, inline);
  const measured = measuredDownload(file.body, file.size, start, signals, kind);
  if (!measured) return attachment(file.name, null, file.size, inline);
  const { readable, writable } = new FixedLengthStream(file.size);
  void measured.pipeTo(writable).catch(() => {
    // The response stream surfaces the error, and the meter records the outcome.
  });
  return attachment(file.name, readable, file.size, inline);
}

export async function readForm(request: Request) {
  const body = await boundedBody(request, 4096);
  if (!body) return;
  const contentType = request.headers.get('content-type');
  if (!contentType) return;
  try {
    return await new Response(body, { headers: { 'content-type': contentType } }).formData();
  } catch {
    return;
  }
}
