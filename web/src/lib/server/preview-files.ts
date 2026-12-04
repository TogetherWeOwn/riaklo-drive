import { ok, problem, type Entry, type FolderId, type Listing, type Result, type UploadInput } from '../drive.ts';

const MiB = 1024 * 1024;
export const PREVIEW_PART_BYTES = MiB;
export const PREVIEW_SESSION_SECONDS = 3600;
const MAX_UPLOAD_BYTES = 8 * MiB;
const QUOTA_BYTES = 16 * MiB;
const MAX_ITEMS = 100;
const GRANT_MS = 60_000;
const encoded = new TextEncoder();
const welcome = encoded.encode('This is a fictional document for the Drive preview.\n');

export function validId(id: string): boolean {
  return /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(id);
}

export function previewSeed(now: number): Entry[] {
  return [
    { id: crypto.randomUUID(), kind: 'folder', parent: null, name: 'Projects', modifiedAt: now },
    { id: crypto.randomUUID(), kind: 'folder', parent: null, name: 'Archive', modifiedAt: now },
    { id: crypto.randomUUID(), kind: 'file', parent: null, name: 'Welcome.txt', size: welcome.byteLength, modifiedAt: now }
  ];
}

type Pending = UploadInput & { parts: number[] };
type Grant = { token: string; expiresAt: number };
export type PreviewState = {
  expiresAt: number;
  entries: Entry[];
  pending: Pending[];
  grants: Record<string, Grant>;
};
export type PartStorage = {
  get<T>(key: string): T | undefined;
  put<T>(key: string, value: T): void;
  delete(key: string): unknown;
};

function nameOf(raw: string): string | undefined {
  const name = raw.trim().normalize('NFC');
  if (name.length === 0 || name.length > 120 || name === '.' || name === '..') return;
  if (/[\/\\\p{Cc}]/u.test(name) || !name.isWellFormed()) return;
  return name;
}

function quota(state: PreviewState): Listing['quota'] {
  const used = state.entries.reduce((bytes, entry) => bytes + (entry.kind === 'file' ? entry.size : 0), 0);
  const reserved = state.pending.reduce((bytes, upload) => bytes + upload.size, 0);
  return { used, reserved, limit: QUOTA_BYTES };
}

export class PreviewFiles {
  private state: PreviewState;
  private parts: PartStorage;
  private now: number;

  constructor(state: PreviewState, parts: PartStorage, now: number) {
    this.state = state;
    this.parts = parts;
    this.now = now;
  }

  list(folder: FolderId): Result<Listing> {
    const path: Listing['path'] = [];
    let id = folder;
    while (id !== null) {
      const current = this.state.entries.find((entry) => entry.id === id && entry.kind === 'folder');
      if (!current) return problem('missing');
      path.unshift({ id, name: current.name });
      id = current.parent;
    }
    const entries = this.state.entries.filter((entry) => entry.parent === folder).sort((a, b) =>
      a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'folder' ? -1 : 1
    );
    const pendingUploads = this.state.pending.filter((item) => item.parent === folder).map(({ id, name, size }) => ({ id, name, size }));
    return ok({ entries, pendingUploads, path, quota: quota(this.state), maxUploadBytes: MAX_UPLOAD_BYTES });
  }

  private checkName(parent: FolderId, raw: string, skipId?: string): Result<string> {
    const name = nameOf(raw);
    if (!name) return problem('invalid');
    if (parent !== null && !this.state.entries.some((e) => e.id === parent && e.kind === 'folder')) {
      return problem('missing');
    }
    const taken = (item: { id: string; parent: FolderId; name: string }) =>
      item.parent === parent && item.name === name && item.id !== skipId;
    if (this.state.entries.some(taken) || this.state.pending.some(taken)) return problem('duplicate');
    return ok(name);
  }

  private hasRoom() {
    return this.state.entries.length + this.state.pending.length < MAX_ITEMS;
  }

  createFolder(parent: FolderId, raw: string): Result<Entry> {
    const name = this.checkName(parent, raw);
    if (!name.ok) return name;
    if (!this.hasRoom()) return problem('workspaceFull');
    const entry: Entry = { id: crypto.randomUUID(), parent, name: name.value, kind: 'folder', modifiedAt: this.now };
    this.state.entries.push(entry);
    return ok(entry);
  }

  rename(id: string, raw: string): Result<Entry> {
    const entry = this.state.entries.find((item) => item.id === id);
    if (!entry) return problem('missing');
    const name = this.checkName(entry.parent, raw, id);
    if (!name.ok) return name;
    entry.name = name.value;
    entry.modifiedAt = this.now;
    return ok(entry);
  }

  remove(id: string): Result<null> {
    const index = this.state.entries.findIndex((entry) => entry.id === id);
    if (index === -1) return problem('missing');
    if (this.state.entries.some((e) => e.parent === id) || this.state.pending.some((u) => u.parent === id)) {
      return problem('notEmpty');
    }
    const [entry] = this.state.entries.splice(index, 1);
    if (entry.kind === 'file') {
      const count = Math.ceil(entry.size / PREVIEW_PART_BYTES);
      for (let part = 1; part <= count; part++) this.parts.delete(`${id}:${part}`);
      delete this.state.grants[id];
    }
    return ok(null);
  }

  beginUpload(input: UploadInput) {
    if (!validId(input.id) || !Number.isSafeInteger(input.size) || input.size < 0) return problem('invalid');
    if (input.size > MAX_UPLOAD_BYTES) return problem('tooLarge');
    const ticket = { id: input.id, partBytes: PREVIEW_PART_BYTES };
    const prior = this.state.pending.find((upload) => upload.id === input.id);
    if (prior) {
      if (prior.name !== nameOf(input.name) || prior.parent !== input.parent || prior.size !== input.size) {
        return problem('invalid');
      }
      return ok(ticket);
    }
    if (this.state.entries.some((entry) => entry.id === input.id)) return problem('invalid');
    const name = this.checkName(input.parent, input.name);
    if (!name.ok) return name;
    if (!this.hasRoom()) return problem('workspaceFull');
    const { used, reserved, limit } = quota(this.state);
    if (used + reserved + input.size > limit) return problem('quota');
    this.state.pending.push({ id: input.id, parent: input.parent, name: name.value, size: input.size, parts: [] });
    return ok(ticket);
  }

  putPart(id: string, part: number, bytes: ArrayBuffer): Result<null> {
    const pending = this.state.pending.find((upload) => upload.id === id);
    if (!pending) return problem('missing');
    const size = Math.min(PREVIEW_PART_BYTES, pending.size - (part - 1) * PREVIEW_PART_BYTES);
    if (!Number.isInteger(part) || part < 1 || size <= 0 || bytes.byteLength !== size) return problem('invalid');
    this.parts.put(`${id}:${part}`, bytes);
    if (!pending.parts.includes(part)) pending.parts.push(part);
    return ok(null);
  }

  completeUpload(id: string): Result<Entry> {
    const existing = this.state.entries.find((entry) => entry.id === id && entry.kind === 'file');
    if (existing) return ok(existing);
    const index = this.state.pending.findIndex((upload) => upload.id === id);
    if (index === -1) return problem('missing');
    const { parent, name, size, parts } = this.state.pending[index];
    if (parts.length !== Math.ceil(size / PREVIEW_PART_BYTES)) return problem('incomplete');
    const entry: Entry = { id, parent, name, size, kind: 'file', modifiedAt: this.now };
    this.state.pending.splice(index, 1);
    this.state.entries.push(entry);
    return ok(entry);
  }

  abortUpload(id: string): Result<null> {
    const index = this.state.pending.findIndex((upload) => upload.id === id);
    if (index !== -1) {
      const [upload] = this.state.pending.splice(index, 1);
      for (const part of upload.parts) this.parts.delete(`${id}:${part}`);
    }
    return ok(null);
  }

  presignDownload(id: string) {
    if (!this.state.entries.some((entry) => entry.id === id && entry.kind === 'file')) return problem('missing');
    const prior = this.state.grants[id];
    const grant = prior && prior.expiresAt > this.now ? prior : { token: crypto.randomUUID(), expiresAt: this.now + GRANT_MS };
    this.state.grants[id] = grant;
    return ok({ url: `/api/download/${id}?grant=${grant.token}`, expiresAt: grant.expiresAt });
  }

  redeemDownload(id: string, token: string) {
    const entry = this.state.entries.find((item) => item.id === id && item.kind === 'file');
    if (!entry || entry.kind !== 'file') return problem('missing');
    const grant = this.state.grants[id];
    if (!grant || grant.token !== token || grant.expiresAt <= this.now) return problem('expired');
    const parts: ArrayBuffer[] = [];
    const count = Math.ceil(entry.size / PREVIEW_PART_BYTES);
    for (let part = 1; part <= count; part++) {
      const bytes = this.parts.get<ArrayBuffer>(`${id}:${part}`);
      if (!bytes) return problem('unavailable');
      parts.push(bytes);
    }
    return ok({ name: entry.name, parts });
  }
}

export function seedWorkspace(parts: PartStorage, now: number, expiresAt: number): PreviewState {
  const entries = previewSeed(now);
  parts.put(`${entries[2].id}:1`, welcome.buffer.slice(0));
  return { entries, expiresAt, pending: [], grants: {} };
}
