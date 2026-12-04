import { ok, problem, type Result, type Upload, type UploadInput } from '../drive';
import { MAX_TRANSFER_BYTES } from '../transfer-limits';
import type { Library } from './library';
import { Storage } from './storage';
import type { TransferUpload } from './transfer-upload';

export class Transfers {
  constructor(
    private readonly accountId: string,
    private readonly library: Library,
    private readonly uploads: DurableObjectNamespace<TransferUpload>,
    private readonly service: Fetcher,
    private readonly betaMaxFileBytes?: number
  ) {}

  private upload(id: string) {
    return this.uploads.getByName(JSON.stringify([this.accountId, id]));
  }

  get maxUploadBytes() {
    return this.betaMaxFileBytes ?? MAX_TRANSFER_BYTES;
  }

  async quota() {
    if (this.betaMaxFileBytes === undefined) return null;
    try {
      const [limit, usage] = await Promise.all([
        new Storage(this.service).evaluationLimit(), this.library.storageUsage()
      ]);
      return ok({ ...usage, limit });
    } catch {
      return problem('unavailable');
    }
  }

  async beginUpload(input: UploadInput): Promise<Result<Upload>> {
    if (input.size > this.maxUploadBytes) return problem('tooLarge');
    let limit: number | null;
    try {
      limit = this.betaMaxFileBytes === undefined ? null : await new Storage(this.service).evaluationLimit();
    } catch {
      return problem('unavailable');
    }
    return this.upload(input.id).begin(this.accountId, input, limit);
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
    if (!row || row.pendingSize !== null || row.trashRoot !== null) return problem('missing');
    return new Storage(this.service).download(row);
  }
}
