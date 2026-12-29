import { WorkerEntrypoint } from 'cloudflare:workers';
import { ok, problem, type Entry, type Result } from '../drive';
import { MAX_TRANSFER_BYTES, PART_BYTES } from '../transfer-limits';
import { isDisabled } from './abuse';
import { isSyntheticMember, libraryPreviewSite, type WorkerEnv } from './core';
import { validId } from './entry-input';
import { hasActiveDriveSeat } from './invitations';
import { Library } from './library';
import { Lifecycle } from './lifecycle';
import { Signals } from './signals';
import { Transfers } from './transfers';

export type SavedFile = { id: string; name: string };

const file = (entry: Entry): Result<SavedFile> => ok({ id: entry.id, name: entry.name });

const MAX_NAME = 120;
const NAME_ATTEMPTS = 100;

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/**
 * The name for the given attempt: the attachment name, then "name (2).ext", "name (3).ext" and so on, within
 * Drive's 120-character limit. The extension is the text from the last dot and stays whole while it fits with the
 * count and at least one stem character. The stem is cut by whole characters. An extension too long for that
 * makes the whole name the stem, so it is cut from the end and the count goes last.
 */
export function savedName(raw: string, attempt: number): string {
  let clean = raw.toWellFormed().normalize('NFC').replace(/[/\\\p{Cc}]/gu, '_').trim();
  if (!clean || clean === '.' || clean === '..') clean = 'attachment';
  const suffix = attempt > 1 ? ` (${attempt})` : '';
  const dot = clean.lastIndexOf('.');
  const extension = dot > 0 && clean.length - dot + suffix.length < MAX_NAME ? clean.slice(dot) : '';
  const room = MAX_NAME - suffix.length - extension.length;
  let stem = '';
  for (const { segment } of graphemes.segment(clean.slice(0, clean.length - extension.length))) {
    if (stem.length + segment.length > room) break;
    stem += segment;
  }
  return `${stem.trimEnd() || 'attachment'.slice(0, room)}${suffix}${extension}`;
}

/**
 * Riaklo Mail saves a message attachment into the member's own Drive through this
 * private service binding. Mail names the core account and a stable operation id.
 * The entry id is a keyed hash of both, so only a file this entrypoint saved for that
 * account can be found or returned again, and a repeated save returns the first file.
 */
export class MailSave extends WorkerEntrypoint<WorkerEnv> {
  async find(accountId: string, operationId: string): Promise<Result<SavedFile>> {
    const member = await this.member(accountId, operationId);
    if (!member.ok) return member;
    const found = await member.value.library.find(member.value.id);
    return found.ok ? file(found.value) : found;
  }

  async save(accountId: string, operationId: string, name: string, bytes: ArrayBuffer): Promise<Result<SavedFile>> {
    const member = await this.member(accountId, operationId);
    if (!member.ok) return member;
    const { id, library, uploads } = member.value;
    const found = await library.find(id);
    if (found.ok) return file(found.value);
    const size = bytes.byteLength;
    // A started save keeps the name it reserved. Otherwise take the first free name in the root folder.
    const reserved = (await library.transfer(id))?.name;
    let begun = await uploads.beginUpload({ id, parent: null, name: reserved ?? savedName(name, 1), size });
    for (let attempt = 2; !reserved && !begun.ok && begun.problem === 'duplicate' && attempt <= NAME_ATTEMPTS; attempt++) {
      begun = await uploads.beginUpload({ id, parent: null, name: savedName(name, attempt), size });
    }
    // The member discarded this pending save, or it ran out of time: it is gone and stays gone, as after Trash.
    if (!begun.ok) return begun.problem === 'expired' ? problem('missing') : begun;
    if (begun.value.completed) return file(begun.value.completed);
    for (let offset = 0; offset < size; offset += PART_BYTES) {
      const put = await uploads.putPart(id, offset / PART_BYTES + 1, bytes.slice(offset, offset + PART_BYTES));
      if (!put.ok) {
        // A save of the same operation that ran alongside this one may have stored the file first.
        const stored = await library.find(id);
        return stored.ok ? file(stored.value) : put;
      }
    }
    const completed = await uploads.completeUpload(id);
    return completed.ok ? file(completed.value) : completed;
  }

  private async member(accountId: string, operationId: string) {
    const env = this.env;
    const { DRIVE_LIBRARY: db, DRIVE_UPLOADS: uploads, DRIVE_STORAGE: storage, DRIVE_MAIL_SAVE_KEY: key } = env;
    const maxFileBytes = Number(env.BETA_MAX_FILE_BYTES);
    const beta = env.BETA_LIMITS_ENABLED === 'true';
    if (env.DRIVE_MAIL_SAVE_ENABLED !== 'true' || !key || key.length < 32 || !db || !uploads || !storage ||
        env.DRIVE_PAID_PILOT_ENABLED === 'true' ||
        (beta && !(Number.isSafeInteger(maxFileBytes) && maxFileBytes > 0 && maxFileBytes <= MAX_TRANSFER_BYTES))) {
      return problem('unavailable');
    }
    // Core account ids are opaque. Preview ids are UUIDs and core ids are SHA-256 hex.
    if (!/^[\da-f-]{1,64}$/.test(accountId) || !validId(operationId)) return problem('invalid');
    if (env.DRIVE_READ_ONLY === 'true') return problem('readOnly');
    // The members a Drive session admits: a seat holder, or on a test site only, an enrolled synthetic member.
    const admitted = libraryPreviewSite(env)
      ? isSyntheticMember(accountId) && !await isDisabled(db, 'account', accountId) && !!await db.prepare(`
          SELECT 1 FROM drive_preview_enrollment WHERE account_id = ?1
            AND (?2 = 0 OR EXISTS (SELECT 1 FROM drive_beta_members WHERE account_id = ?1))
        `).bind(accountId, beta ? 1 : 0).first()
      : await hasActiveDriveSeat(db, accountId);
    if (!admitted) return problem('unauthorized');
    const signals = new Signals(env.DRIVE_SIGNALS);
    if (env.DRIVE_LIFECYCLE_ENABLED === 'true' && await new Lifecycle(db, accountId, signals).state()) {
      return problem('accountClosed');
    }
    const library = new Library(db, accountId, signals);
    return ok({
      id: await entryId(key, accountId, operationId), library,
      uploads: new Transfers(accountId, library, uploads, storage, beta ? maxFileBytes : undefined)
    });
  }
}

// A version 8 UUID from an HMAC of the account and operation. A client cannot choose it for its own upload.
async function entryId(key: string, accountId: string, operationId: string) {
  const encoder = new TextEncoder();
  const hmac = await crypto.subtle.importKey('raw', encoder.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const bytes = new Uint8Array(await crypto.subtle.sign('HMAC', hmac, encoder.encode(`${accountId}\n${operationId}`))).slice(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
