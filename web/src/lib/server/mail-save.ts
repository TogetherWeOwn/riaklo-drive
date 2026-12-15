import { WorkerEntrypoint } from 'cloudflare:workers';
import { ok, problem, type Entry, type Result } from '../drive';
import { MAX_TRANSFER_BYTES, PART_BYTES } from '../transfer-limits';
import type { WorkerEnv } from './core';
import { validId } from './entry-input';
import { Library } from './library';
import { Lifecycle } from './lifecycle';
import { Signals } from './signals';
import { Transfers } from './transfers';

export type SavedFile = { id: string; name: string };

const file = (entry: Entry): Result<SavedFile> => ok({ id: entry.id, name: entry.name });

/**
 * Riaklo Mail saves a message attachment into the member's own Drive through this
 * private service binding. Mail names the core account and a stable operation id.
 * The operation id is the upload id, so a repeated save returns the first file.
 */
export class MailSave extends WorkerEntrypoint<WorkerEnv> {
  async find(accountId: string, operationId: string): Promise<Result<SavedFile>> {
    const member = await this.member(accountId, operationId);
    if (!member.ok) return member;
    const found = await member.value.library.find(operationId);
    return found.ok ? file(found.value) : found;
  }

  async save(accountId: string, operationId: string, name: string, bytes: ArrayBuffer): Promise<Result<SavedFile>> {
    const member = await this.member(accountId, operationId);
    if (!member.ok) return member;
    const { library, uploads } = member.value;
    const found = await library.find(operationId);
    if (found.ok) return file(found.value);
    const begun = await uploads.beginUpload({ id: operationId, parent: null, name, size: bytes.byteLength });
    if (!begun.ok) return begun;
    if (begun.value.completed) return file(begun.value.completed);
    for (let offset = 0; offset < bytes.byteLength; offset += PART_BYTES) {
      const put = await uploads.putPart(operationId, offset / PART_BYTES + 1, bytes.slice(offset, offset + PART_BYTES));
      if (!put.ok) return put;
    }
    const completed = await uploads.completeUpload(operationId);
    return completed.ok ? file(completed.value) : completed;
  }

  private async member(accountId: string, operationId: string) {
    const env = this.env;
    const { DRIVE_LIBRARY: db, DRIVE_UPLOADS: uploads, DRIVE_STORAGE: storage } = env;
    const maxFileBytes = Number(env.BETA_MAX_FILE_BYTES);
    const beta = env.BETA_LIMITS_ENABLED === 'true';
    if (env.DRIVE_MAIL_SAVE_ENABLED !== 'true' || !db || !uploads || !storage || env.DRIVE_PAID_PILOT_ENABLED === 'true' ||
        (beta && !(Number.isSafeInteger(maxFileBytes) && maxFileBytes > 0 && maxFileBytes <= MAX_TRANSFER_BYTES))) {
      return problem('unavailable');
    }
    // Core account ids are opaque. Preview ids are UUIDs and core ids are SHA-256 hex.
    if (!/^[\da-f-]{1,64}$/.test(accountId) || !validId(operationId)) return problem('invalid');
    if (env.DRIVE_READ_ONLY === 'true') return problem('readOnly');
    const signals = new Signals(env.DRIVE_SIGNALS);
    // A core member holds a Drive seat. A test-site member signed in with a preview key.
    const admitted = await db.prepare(`
      SELECT 1 WHERE NOT EXISTS (
        SELECT 1 FROM drive_disabled WHERE target = 'account' AND account_id = ?1 AND target_id = ?1
      ) AND (EXISTS (SELECT 1 FROM drive_invitations WHERE account_id = ?1)
        OR (EXISTS (SELECT 1 FROM drive_preview_enrollment WHERE account_id = ?1)
          AND (?2 = 0 OR EXISTS (SELECT 1 FROM drive_beta_members WHERE account_id = ?1))))
    `).bind(accountId, beta ? 1 : 0).first();
    if (!admitted) return problem('unauthorized');
    if (env.DRIVE_LIFECYCLE_ENABLED === 'true' && await new Lifecycle(db, accountId, signals).state()) {
      return problem('accountClosed');
    }
    const library = new Library(db, accountId, signals);
    return ok({ library, uploads: new Transfers(accountId, library, uploads, storage, beta ? maxFileBytes : undefined) });
  }
}
