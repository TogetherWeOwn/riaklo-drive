import { ok, problem, type Result } from '../drive.ts';
import type { ByteRange } from './download';

const serviceUrl = 'https://storage.internal/objects/';
// The allowance comes from the storage Worker's deployed catalog. Reuse it briefly
// so folder loads and upload starts skip a service call on a warm isolate. Cache
// the value, not a promise: workerd ties pending I/O to the request that started it.
const EVALUATION_TTL = 60 * 1000;
const evaluations = new WeakMap<Fetcher, { limit: number; until: number }>();

export class Storage {
  private readonly service: Fetcher;

  constructor(service: Fetcher) {
    this.service = service;
  }

  async evaluationLimit(): Promise<number> {
    const cached = evaluations.get(this.service);
    if (cached && cached.until > Date.now()) return cached.limit;
    const limit = await this.fetchEvaluationLimit();
    evaluations.set(this.service, { limit, until: Date.now() + EVALUATION_TTL });
    return limit;
  }

  private async fetchEvaluationLimit(): Promise<number> {
    const response = await this.service.fetch('https://storage.internal/beta/evaluation');
    if (!response.ok) throw new Error('Evaluation allowance unavailable');
    const limit = await response.json<number>();
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error('Invalid evaluation allowance');
    return limit;
  }

  async request<T>(
    object: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    options: { uploadId?: string; part?: number; body?: BodyInit } = {}
  ): Promise<T> {
    const url = new URL(object, serviceUrl);
    if (options.uploadId !== undefined) url.searchParams.set('uploadId', options.uploadId);
    if (options.part !== undefined) url.searchParams.set('part', String(options.part));
    const response = await this.service.fetch(url, { method, body: options.body });
    if (!response.ok) throw new Error('Storage request failed');
    return response.json<T>();
  }

  async discard(objectKey: string, uploadId?: string) {
    if (uploadId) await this.request<null>(objectKey, 'DELETE', { uploadId });
    // Completion may have succeeded at S3 before its result reached the caller.
    await this.request<null>(objectKey, 'DELETE');
  }

  async download(
    row: { objectKey: string; name: string; size: number }, range?: ByteRange
  ): Promise<Result<{ name: string; body: ReadableStream<Uint8Array> | null; size: number }, 'downloadUnavailable'>> {
    try {
      const url = await this.request<string>(row.objectKey, 'GET');
      // Keep the upstream bearer URL and object location inside the Worker.
      const headers = new Headers({ 'cache-control': 'no-store' });
      if (range) headers.set('range', `bytes=${range.start}-${range.end}`);
      const file = await fetch(url, { redirect: 'manual', cache: 'no-store', headers });
      const size = range ? range.end - range.start + 1 : row.size;
      const contentRange = range ? `bytes ${range.start}-${range.end}/${row.size}` : null;
      if (file.status !== (range ? 206 : 200) || file.headers.get('content-length') !== String(size) ||
          file.headers.get('content-range') !== contentRange) {
        await file.body?.cancel();
        return problem('downloadUnavailable');
      }
      return ok({ name: row.name, body: file.body, size });
    } catch {
      return problem('downloadUnavailable');
    }
  }
}
