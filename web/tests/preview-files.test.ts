import assert from 'node:assert/strict';
import test from 'node:test';
import { PREVIEW_PART_BYTES, PreviewFiles, seedWorkspace } from '../src/lib/server/preview-files.ts';

function setup() {
  const values = new Map<string, unknown>();
  const storage = {
    get<T>(key: string) { return values.get(key) as T | undefined; },
    put<T>(key: string, value: T) { values.set(key, value); },
    delete(key: string) { return values.delete(key); }
  };
  const state = seedWorkspace(storage, 0, 3_600_000);
  return { files: new PreviewFiles(state, storage, 0), state, storage };
}

test('folders have stable IDs, scoped names and a browsable breadcrumb', () => {
  const { files } = setup();
  const folder = files.createFolder(null, 'Work');
  assert.ok(folder.ok);
  const nested = files.createFolder(folder.value.id, 'Work');
  assert.ok(nested.ok);
  assert.deepEqual(files.createFolder(null, ' Work '), { ok: false, problem: 'duplicate' });
  assert.deepEqual(files.createFolder(null, '../a'), { ok: false, problem: 'invalid' });
  assert.ok(files.rename(folder.value.id, 'Client work').ok);
  const listing = files.list(nested.value.id);
  assert.ok(listing.ok);
  assert.deepEqual(listing.value.path.map((part) => part.name), ['Client work', 'Work']);
  assert.deepEqual(files.remove(folder.value.id), { ok: false, problem: 'notEmpty' });
  assert.ok(files.remove(nested.value.id).ok);
  assert.ok(files.remove(folder.value.id).ok);
});

test('multipart retry preserves accepted bytes and publishes exactly once', () => {
  const { files } = setup();
  const upload = { id: crypto.randomUUID(), parent: null, name: 'fixture.txt', size: PREVIEW_PART_BYTES + 2 };
  assert.ok(files.beginUpload(upload).ok);
  assert.ok(files.beginUpload(upload).ok);
  assert.deepEqual(files.completeUpload(upload.id), { ok: false, problem: 'incomplete' });
  assert.deepEqual(files.putPart(upload.id, 1, new ArrayBuffer(4)), { ok: false, problem: 'invalid' });
  assert.ok(files.putPart(upload.id, 1, new ArrayBuffer(PREVIEW_PART_BYTES)).ok);
  assert.ok(files.putPart(upload.id, 1, new ArrayBuffer(PREVIEW_PART_BYTES)).ok);
  assert.ok(files.putPart(upload.id, 2, new Uint8Array([33, 42]).buffer).ok);
  const completed = files.completeUpload(upload.id);
  assert.ok(completed.ok);
  assert.deepEqual(files.completeUpload(upload.id), completed);
  const listing = files.list(null);
  assert.ok(listing.ok);
  assert.equal(listing.value.entries.filter((entry) => entry.id === upload.id).length, 1);
  assert.equal(listing.value.quota.reserved, 0);
});

test('reservations cap outstanding uploads and are reclaimed when aborted', () => {
  const { files } = setup();
  const max = PREVIEW_PART_BYTES * 8;
  const first = { id: crypto.randomUUID(), parent: null, name: 'first.txt', size: max };
  const second = { id: crypto.randomUUID(), parent: null, name: 'second.txt', size: max };
  assert.ok(files.beginUpload(first).ok);
  assert.deepEqual(files.beginUpload(second), { ok: false, problem: 'quota' });
  assert.deepEqual(files.beginUpload({ ...second, size: max + 1 }), { ok: false, problem: 'tooLarge' });
  assert.ok(files.abortUpload(first.id).ok);
  assert.ok(files.beginUpload(second).ok);
  const listing = files.list(null);
  assert.ok(listing.ok);
  assert.equal(listing.value.quota.reserved, max);
});

test('download grants expire, stay scoped to the workspace and are revoked on delete', () => {
  const { files, state, storage } = setup();
  const id = state.entries.find((entry) => entry.kind === 'file')!.id;
  const signed = files.presignDownload(id);
  assert.ok(signed.ok);
  const grant = new URL(signed.value.url, 'https://test.example').searchParams.get('grant')!;
  const download = files.redeemDownload(id, grant);
  assert.ok(download.ok);
  assert.match(new TextDecoder().decode(download.value.parts[0]), /fictional document/);
  assert.deepEqual(setup().files.redeemDownload(id, grant), { ok: false, problem: 'missing' });
  assert.deepEqual(files.redeemDownload(id, crypto.randomUUID()), { ok: false, problem: 'expired' });
  const expired = new PreviewFiles(state, storage, signed.value.expiresAt);
  assert.deepEqual(expired.redeemDownload(id, grant), { ok: false, problem: 'expired' });
  assert.ok(expired.remove(id).ok);
  assert.deepEqual(expired.redeemDownload(id, grant), { ok: false, problem: 'missing' });
});

test('zero-byte files publish and download as an empty attachment', () => {
  const { files } = setup();
  const input = { id: crypto.randomUUID(), parent: null, name: 'empty.txt', size: 0 };
  assert.ok(files.beginUpload(input).ok);
  assert.ok(files.completeUpload(input.id).ok);
  const signed = files.presignDownload(input.id);
  assert.ok(signed.ok);
  const grant = new URL(signed.value.url, 'https://test.example').searchParams.get('grant')!;
  assert.deepEqual(files.redeemDownload(input.id, grant), { ok: true, value: { name: input.name, parts: [] } });
});
