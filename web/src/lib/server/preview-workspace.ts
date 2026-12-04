import { DurableObject } from 'cloudflare:workers';
import { problem, type CoreFilesClient, type FolderId, type Member, type Result, type UploadInput } from '../drive';
import type { PilotSlot } from './paid-pilot';
import { PREVIEW_SESSION_SECONDS, PreviewFiles, seedWorkspace, type PreviewState } from './preview-files';


export type PreviewMember = Member & { pilotSlot?: PilotSlot };

export class PreviewWorkspace extends DurableObject implements CoreFilesClient {
  async open(secret: string, member?: PreviewMember) {
    const expiresAt = Date.now() + PREVIEW_SESSION_SECONDS * 1000;
    await this.ctx.storage.setAlarm(expiresAt);
    this.ctx.storage.transactionSync(() => {
      const storage = this.ctx.storage.kv;
      storage.put('session-secret', secret);
      if (member) storage.put('library-session', { member, expiresAt });
      else storage.put('state', seedWorkspace(storage, Date.now(), expiresAt));
    });
  }

  private matchesSession(secret: string) {
    const expected = this.ctx.storage.kv.get<string>('session-secret');
    if (!expected || secret.length !== expected.length) return false;
    const encoder = new TextEncoder();
    const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean };
    return subtle.timingSafeEqual(encoder.encode(secret), encoder.encode(expected));
  }

  async session(secret: string, libraryMode: boolean): Promise<PreviewMember | null> {
    if (!this.matchesSession(secret)) return null;
    if (libraryMode) {
      const session = this.ctx.storage.kv.get<{ member: PreviewMember; expiresAt: number }>('library-session');
      return session && session.expiresAt > Date.now() ? session.member : null;
    }
    const state = this.ctx.storage.kv.get<PreviewState>('state');
    return state && state.expiresAt > Date.now() ? { accountId: this.ctx.id.toString(), name: 'Preview account' } : null;
  }

  async close(secret: string) {
    if (this.matchesSession(secret)) await this.alarm();
  }

  async alarm() {
    await this.ctx.storage.deleteAll();
    await this.ctx.storage.deleteAlarm();
  }

  private run<T>(operation: (files: PreviewFiles) => Result<T>, write = true): Result<T> {
    return this.ctx.storage.transactionSync(() => {
      const storage = this.ctx.storage.kv;
      const state = storage.get<PreviewState>('state');
      const now = Date.now();
      if (!state || state.expiresAt <= now) return problem('unauthorized');
      const result = operation(new PreviewFiles(state, storage, now));
      if (result.ok && write) storage.put('state', state);
      return result;
    });
  }

  async list(folder: FolderId) {
    return this.run((files) => files.list(folder), false);
  }

  async createFolder(parent: FolderId, name: string) {
    return this.run((files) => files.createFolder(parent, name));
  }

  async rename(id: string, name: string) {
    return this.run((files) => files.rename(id, name));
  }

  async remove(id: string) {
    return this.run((files) => files.remove(id));
  }

  async beginUpload(input: UploadInput) {
    return this.run((files) => files.beginUpload(input));
  }

  async putPart(id: string, part: number, bytes: ArrayBuffer) {
    return this.run((files) => files.putPart(id, part, bytes));
  }

  async completeUpload(id: string) {
    return this.run((files) => files.completeUpload(id));
  }

  async abortUpload(id: string) {
    return this.run((files) => files.abortUpload(id));
  }

  async presignDownload(id: string) {
    return this.run((files) => files.presignDownload(id));
  }

  async redeemDownload(id: string, token: string) {
    return this.run((files) => files.redeemDownload(id, token), false);
  }
}
