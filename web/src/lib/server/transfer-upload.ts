import { DurableObject } from 'cloudflare:workers';
import { ok, problem, type UploadInput } from '../drive.ts';
import { partDigest } from '../part-digest.ts';
import { MAX_TRANSFER_BYTES, PART_BYTES } from '../transfer-limits.ts';
import { nameOf } from './entry-input.ts';
import { Library } from './library.ts';
import { Storage } from './storage.ts';
import { Signals } from './signals.ts';

const UPLOAD_LIFETIME = 24 * 60 * 60 * 1000;
const CLEANUP_RETRY = 60 * 1000;

type Binding = { DRIVE_LIBRARY: D1Database; DRIVE_STORAGE: Fetcher; DRIVE_SIGNALS?: AnalyticsEngineDataset };
type Owner = { accountId: string; id: string };
type DiscardOutcome = 'cancelled' | 'expired';
type UploadState = {
  owner: Owner;
  uploadId?: string;
  stagingKey?: string;
  parts: { digest: string; etag?: string }[];
  startFailed?: boolean;
  // Persist deletion intent before the first destructive S3 call.
  discarding?: boolean;
  discardOutcome?: DiscardOutcome;
  cancelledAt?: number;
};

export class TransferUpload extends DurableObject<Binding> {
  private queue = Promise.resolve();

  // An S3 request yields to other RPCs. Keep state transitions for this account
  // and file in order across interleaved calls and alarm delivery.
  private run<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation);
    this.queue = result.then(() => {}, () => {});
    return result;
  }

  private library(owner: Owner) {
    return new Library(this.env.DRIVE_LIBRARY, owner.accountId, new Signals(this.env.DRIVE_SIGNALS));
  }

  private storage() {
    return new Storage(this.env.DRIVE_STORAGE);
  }

  private save(state: UploadState) {
    return this.ctx.storage.put('upload', state);
  }

  private async overAllowance(library: Library, allowance: number) {
    const { used, reserved } = await library.storageUsage();
    return used + reserved > allowance;
  }

  begin(accountId: string, input: UploadInput, storageLimit: number | null = null, checkExisting = false) {
    return this.run(async () => {
      const name = nameOf(input.name);
      if (!name || input.size < 0) return problem('invalid');
      if (input.size > MAX_TRANSFER_BYTES) return problem('tooLarge');
      const owner = { accountId, id: input.id };
      const library = this.library(owner);
      const [row, discarded, saved] = await Promise.all([
        library.transfer(input.id),
        this.ctx.storage.get('discarded'),
        this.ctx.storage.get<UploadState>('upload')
      ]);
      if (row && (row.name !== name || row.parent !== input.parent || (row.pendingSize ?? row.size) !== input.size)) {
        return problem('duplicate');
      }
      if (row?.pendingSize === null) {
        const completed = await library.find(input.id);
        return completed.ok ? ok({ id: input.id, partBytes: PART_BYTES, completed: completed.value }) : completed;
      }
      if (row && row.addedAt + UPLOAD_LIFETIME <= Date.now()) return problem('expired');
      if (discarded) return problem('expired');
      const state: UploadState = saved ?? { owner, parts: [] };
      if (state.discarding) return problem('expired');
      if (state.startFailed) return problem('unavailable');
      const objectKey = row?.objectKey ?? crypto.randomUUID();
      if (row) {
        if (checkExisting && storageLimit !== null && await this.overAllowance(library, storageLimit)) {
          return problem('quota');
        }
        await this.ctx.storage.setAlarm(row.addedAt + UPLOAD_LIFETIME);
      } else {
        await this.ctx.storage.setAlarm(Date.now() + UPLOAD_LIFETIME);
        await this.save(state);
        const reserved = await library.reserve({ ...input, name }, objectKey, storageLimit);
        if (!reserved.ok) return reserved;
        new Signals(this.env.DRIVE_SIGNALS).upload('started');
      }
      if (!state.uploadId && input.size > 0) {
        try {
          state.uploadId = await this.storage().request<string>(objectKey, 'POST');
        } catch {
          // No part can be sent before initiation succeeds. Set the retry alarm
          // before D1 cleanup so an interrupted request can release the reservation.
          state.startFailed = true;
          await this.save(state);
          await this.ctx.storage.setAlarm(Date.now() + CLEANUP_RETRY);
          await this.discardWithRetry(owner);
          return problem('unavailable');
        }
        await this.save(state);
      }
      return ok({
        id: input.id,
        partBytes: PART_BYTES,
        acceptedPartDigests: state.parts.flatMap(({ digest, etag }) => etag ? [digest] : [])
      });
    });
  }

  put(owner: Owner, number: number, bytes: ArrayBuffer, allowance?: number) {
    return this.run(async () => {
      const library = this.library(owner);
      const [row, discarded, state] = await Promise.all([
        library.transfer(owner.id),
        this.ctx.storage.get('discarded'),
        this.ctx.storage.get<UploadState>('upload')
      ]);
      if (!row || row.pendingSize === null) return problem('missing');
      if (row.addedAt + UPLOAD_LIFETIME <= Date.now() || discarded || state?.discarding) return problem('expired');
      if (allowance !== undefined && await this.overAllowance(library, allowance)) return problem('quota');
      if (!state?.uploadId) return problem('incomplete');
      const size = Math.min(row.pendingSize - (number - 1) * PART_BYTES, PART_BYTES);
      if (size <= 0 || bytes.byteLength !== size) return problem('invalid');
      if (number > state.parts.length + 1 || (number > 1 && !state.parts[number - 2]?.etag)) {
        return problem('incomplete');
      }
      const digest = await partDigest(bytes);
      const prior = state.parts[number - 1];
      if (prior?.digest !== undefined && prior.digest !== digest) return problem('partMismatch');
      if (prior?.etag) return ok(null);
      const part = { digest, etag: undefined as string | undefined };
      state.parts[number - 1] = part;
      // Bind retries to these bytes even if S3 accepts the part and its reply is lost.
      await this.save(state);
      try {
        part.etag = await this.storage().request<string>(row.objectKey, 'PUT', {
          uploadId: state.uploadId, part: number, body: bytes
        });
      } catch {
        return problem('unavailable');
      }
      await this.save(state);
      return ok(null);
    });
  }

  complete(owner: Owner, allowance?: number) {
    return this.run(async () => {
      const library = this.library(owner);
      const [row, discarded, state] = await Promise.all([
        library.transfer(owner.id),
        this.ctx.storage.get('discarded'),
        this.ctx.storage.get<UploadState>('upload')
      ]);
      if (!row) return problem('missing');
      if (row.pendingSize === null) {
        if (state?.stagingKey) await this.finishPublished(state, row.objectKey);
        return library.find(owner.id);
      }
      if (row.addedAt + UPLOAD_LIFETIME <= Date.now() || discarded || state?.discarding) return problem('expired');
      if (allowance !== undefined && await this.overAllowance(library, allowance)) return problem('quota');
      if (!state) return problem('incomplete');
      const size = row.pendingSize;
      let completion: { uploadId: string; body: string } | undefined;
      if (size > 0) {
        const parts = state.parts.flatMap(({ etag }, index) => etag ? [{ etag, number: index + 1 }] : []);
        if (!state.uploadId || parts.length !== Math.ceil(size / PART_BYTES)) return problem('incomplete');
        completion = { uploadId: state.uploadId, body: JSON.stringify({ size, parts }) };
      }
      // The fixed-size parts and ordered server-computed SHA-256 digests identify
      // the content without buffering the file. The size also binds the last part.
      const hash = await partDigest(new TextEncoder().encode(
        `v1:${size}:${state.parts.map(({ digest }) => digest).join('')}`
      ).buffer);
      if (!state.stagingKey) {
        state.stagingKey = row.objectKey;
        await this.save(state);
      }
      const reused = await library.publish(owner.id, hash, true);
      if (reused.ok) {
        await this.finishPublished(state, reused.objectKey);
        return ok(reused.value);
      }
      if (reused.problem !== 'incomplete') return reused;
      try {
        await this.storage().request<null>(row.objectKey, completion ? 'POST' : 'PUT', completion);
      } catch {
        return problem('unavailable');
      }
      const result = await library.publish(owner.id, hash);
      if (!result.ok) return result;
      await this.finishPublished(state, result.objectKey);
      return ok(result.value);
    });
  }

  private async finishPublished(state: UploadState, publishedKey?: string) {
    try {
      const key = state.stagingKey;
      // The alarm may recover after publication committed but its reply was lost.
      // Once the staging key has no references, nothing can attach it again.
      if (key && (publishedKey === undefined
        ? !await this.library(state.owner).referencesObject(key)
        : key !== publishedKey)) {
        await this.storage().discard(key, state.uploadId);
      }
      await this.ctx.storage.delete(['upload', 'releasedAt']);
      return true;
    } catch {
      await this.ctx.storage.setAlarm(Date.now() + CLEANUP_RETRY);
      return false;
    }
  }

  abort(owner: Owner, outcome: DiscardOutcome = 'cancelled') {
    return this.run(() => this.discardWithRetry(owner, outcome));
  }

  private async discardWithRetry(owner: Owner, outcome: DiscardOutcome = 'expired') {
    try {
      return await this.discard(owner, outcome);
    } catch {
      await this.ctx.storage.setAlarm(Date.now() + CLEANUP_RETRY);
      return problem('unavailable');
    }
  }

  private async discardMarker(owner: Owner, state: UploadState | undefined, outcome: DiscardOutcome) {
    const storage = this.ctx.storage;
    if (outcome === 'cancelled' && (state || await storage.get('releasedAt') || await storage.get('discarded'))) {
      const cancelledAt = Date.now();
      let marked = false;
      try {
        // A member's discard gets a full day, even if saving the upload fails.
        await storage.put('discarded', cancelledAt);
        marked = true;
      } finally {
        // If the marker failed instead, the alarm can recover from the upload.
        if (state || !marked) {
          await this.save({ ...(state ?? { owner, parts: [] }), discarding: true, discardOutcome: outcome, cancelledAt });
        }
      }
    }
    const marker = await storage.get<true | number>('discarded');
    // Cleanup must keep the newer of the two writes without restarting the clock.
    if (state?.discardOutcome === 'cancelled' && (typeof marker !== 'number' || marker < (state.cancelledAt ?? 0))) {
      const cancelledAt = state.cancelledAt ?? Date.now();
      await storage.put('discarded', cancelledAt);
      return cancelledAt;
    }
    return marker;
  }

  private async discard(owner: Owner, outcome: DiscardOutcome) {
    const saved = await this.ctx.storage.get<UploadState>('upload');
    const marker = await this.discardMarker(owner, saved, outcome);
    const library = this.library(owner);
    const row = await library.transfer(owner.id);
    if (!row && saved?.startFailed) {
      // D1 released the reservation but lost its reply. Keep releasedAt.
      await this.ctx.storage.delete('upload');
      return ok(null);
    }
    if (!row) {
      if (saved && marker) await this.ctx.storage.delete('upload');
      return marker ? ok(null) : problem('missing');
    }
    if (row.pendingSize === null) return problem('missing');
    const state: UploadState = saved ?? { owner, parts: [] };
    if (typeof marker === 'number') {
      state.discardOutcome = 'cancelled';
      state.cancelledAt = marker;
    }
    if (!state.startFailed) {
      state.discarding = true;
      state.discardOutcome ??= outcome;
      await this.save(state);
      await this.storage().discard(row.objectKey, state.uploadId);
    }
    // A failed start that nobody discarded has no outcome and can start again.
    if (state.discardOutcome) {
      if (!marker) await this.ctx.storage.put('discarded', state.discardOutcome === 'cancelled' ? Date.now() : true);
    } else if (state.startFailed) {
      await this.ctx.storage.put('releasedAt', Date.now());
    }
    if (await library.discard(owner.id) && state.discardOutcome) {
      new Signals(this.env.DRIVE_SIGNALS).upload(state.discardOutcome);
    }
    await this.ctx.storage.delete('upload');
    return ok(null);
  }

  override async alarm() {
    await this.run(async () => {
      const state = await this.ctx.storage.get<UploadState>('upload');
      if (state) {
        const result = await this.discardWithRetry(state.owner);
        if (!result.ok) {
          if (result.problem === 'unavailable' || !await this.finishPublished(state)) return;
        }
      }
      // Remember a released start for a day without blocking retries. A member's
      // discard starts its own full day of suppression, even across cleanup alarms.
      let since = await this.ctx.storage.get<true | number>('discarded')
        ?? await this.ctx.storage.get<number>('releasedAt');
      if (since === true) {
        since = Date.now();
        await this.ctx.storage.put('releasedAt', since);
        await this.ctx.storage.delete(['upload', 'discarded']);
      }
      if (typeof since === 'number' && since + UPLOAD_LIFETIME > Date.now()) {
        await this.ctx.storage.setAlarm(since + UPLOAD_LIFETIME);
        return;
      }
      await this.ctx.storage.deleteAll();
    });
  }
}
