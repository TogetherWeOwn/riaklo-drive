import { ok, problem } from '../drive';

const serviceUrl = 'https://storage.internal/objects/';

export class Storage {
  constructor(private readonly service: Fetcher) {}

  async evaluationLimit(): Promise<number> {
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

  async download(row: { objectKey: string; name: string; size: number }) {
    try {
      const url = await this.request<string>(row.objectKey, 'GET');
      // Keep the upstream bearer URL and object location inside the Worker.
      const file = await fetch(url, { redirect: 'manual', cache: 'no-store' });
      if (file.status !== 200 || file.headers.get('content-length') !== String(row.size)) {
        await file.body?.cancel();
        return problem('downloadUnavailable');
      }
      return ok({ name: row.name, body: file.body, size: row.size });
    } catch {
      return problem('downloadUnavailable');
    }
  }
}
