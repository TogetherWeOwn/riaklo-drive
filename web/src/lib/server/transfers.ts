import { ok, problem, type UploadInput } from '../drive';
import type { Library } from './library';
import { Storage } from './storage';
import type { TransferUpload } from './transfer-upload';

export class Transfers {
  constructor(
    private readonly accountId: string,
    private readonly library: Library,
    private readonly uploads: DurableObjectNamespace<TransferUpload>,
    private readonly service: Fetcher
  ) {}

  private upload(id: string) {
    return this.uploads.getByName(JSON.stringify([this.accountId, id]));
  }

  beginUpload(input: UploadInput) {
    return this.upload(input.id).begin(this.accountId, input);
  }

  putPart(id: string, part: number, bytes: ArrayBuffer) {
    return this.upload(id).put({ accountId: this.accountId, id }, part, bytes);
  }

  completeUpload(id: string) {
    return this.upload(id).complete({ accountId: this.accountId, id });
  }

  abortUpload(id: string) {
    return this.upload(id).abort({ accountId: this.accountId, id });
  }

  async download(id: string) {
    const row = await this.library.transfer(id);
    if (!row || row.pendingSize !== null) return problem('missing');
    try {
      const url = await new Storage(this.service).request<string>(row.objectKey, 'GET');
      // Keep the short-lived bearer URL and storage location inside the Worker.
      const file = await fetch(url, { redirect: 'manual', cache: 'no-store' });
      if (file.status !== 200 || file.headers.get('content-length') !== String(row.size)) {
        await file.body?.cancel();
        return problem('unavailable');
      }
      return ok({ name: row.name, body: file.body, size: row.size });
    } catch {
      return problem('unavailable');
    }
  }
}
