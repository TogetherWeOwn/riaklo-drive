import { error, json, type RequestEvent } from '@sveltejs/kit';
import { problems, type Problem, type Result } from '$lib/drive';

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
      if (done) return bytes.buffer.slice(0, length);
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
