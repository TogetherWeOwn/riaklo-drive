import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { PART_BYTES } from '../src/lib/transfer-limits.ts';
import { member } from './transfer_acceptance.mjs';

const retention = 30 * 24 * 60 * 60 * 1000;
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

export async function proveDuplicateCopies(origin, keys, db, worker, fake, baseline) {
  const a = await member(origin, keys.PREVIEW_KEY);
  const b = await member(origin, keys.PREVIEW_SECOND_KEY);
  const bytes = Buffer.concat([Buffer.alloc(PART_BYTES, 0x61), Buffer.alloc(31, 0x62)]);
  const size = bytes.length;
  const first = randomUUID();
  const copy = randomUUID();
  const orphan = randomUUID();

  async function command(send, operation, id, fields, status = 200) {
    const response = await send('/api/upload', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ operation, id, ...fields })
    });
    assert.equal(response.status, status);
    return response.json();
  }

  async function part(send, id, number, body, status = 200) {
    const response = await send(`/api/upload/${id}/${number}`, { method: 'PUT', body });
    assert.equal(response.status, status);
    await response.body?.cancel();
  }

  async function stage(send, id, name, payload, losePartReply = false) {
    const fields = { name, size: payload.length, parent: null };
    await command(send, 'start', id, fields);
    if (losePartReply) {
      fake.arm('aborted_connection');
      await part(send, id, 1, payload.subarray(0, PART_BYTES), 503);
      assert.equal(fake.storedBytes().parts, PART_BYTES);
    }
    for (let offset = 0; offset < payload.length; offset += PART_BYTES) {
      await part(send, id, offset / PART_BYTES + 1, payload.subarray(offset, offset + PART_BYTES));
      if (losePartReply && offset === 0) assert.equal(fake.storedBytes().parts, PART_BYTES);
    }
    return fields;
  }

  async function finish(send, id) {
    const published = await command(send, 'complete', id);
    assert.equal(published.id, id);
    return published;
  }

  async function upload(send, id, name, payload, losePartReply = false) {
    const fields = await stage(send, id, name, payload, losePartReply);
    if (losePartReply) fake.arm('completion_reply_lost');
    const published = await finish(send, id);
    const inventory = fake.inventory();
    assert.deepEqual(await command(send, 'complete', id), published);
    assert.deepEqual((await command(send, 'start', id, fields)).completed, published);
    assert.deepEqual(fake.inventory(), inventory);
  }

  async function verify(send, path, status = 200, payload = bytes) {
    const response = await send(path);
    assert.equal(response.status, status);
    const body = await response.arrayBuffer();
    if (status === 200) assert.equal(digest(Buffer.from(body)), digest(payload));
  }

  async function action(operation, id) {
    const response = await a((operation === 'trash' ? '/' : '/data') + '?/' + operation, {
      method: 'POST', body: new URLSearchParams({ id })
    });
    assert.equal(response.status, 200);
    await response.body?.cancel();
  }

  const stored = () => db.prepare('SELECT coalesce(sum(bytes), 0) AS bytes FROM drive_usage').first('bytes');
  const reserved = () => db.prepare('SELECT coalesce(sum(pending_size), 0) AS bytes FROM drive_entries').first('bytes');
  const key = (id, name) => db.prepare('SELECT object_key FROM drive_entries WHERE id = ? AND name = ?')
    .bind(id, name).first('object_key');
  const sweep = async (result = 'ok') => assert.equal((await worker.scheduled({ scheduledTime: Date.now() })).outcome, result);

  await upload(a, first, 'First.bin', bytes, true);
  await stage(a, copy, 'Copy.bin', bytes);
  if (!baseline) fake.arm('abort_5xx');
  const copied = await finish(a, copy);
  assert.equal(await stored(), 2 * size);
  assert.equal(await reserved(), 0);
  assert.equal(fake.storedBytes().parts, baseline ? 0 : size);
  assert.deepEqual(await finish(a, copy), copied);
  assert.equal(fake.storedBytes().parts, 0, 'Retry must clean the superseded parts');
  await upload(b, first, 'Other.bin', bytes);
  assert.notEqual(await key(first, 'First.bin'), await key(first, 'Other.bin'));
  if (!baseline) assert.equal(await key(first, 'First.bin'), await key(copy, 'Copy.bin'));
  await verify(b, '/api/download/' + copy, 404);
  await verify(b, '/api/download/' + first);

  await command(a, 'start', orphan, { name: 'Abandoned.bin', size, parent: null });
  await part(a, orphan, 1, bytes.subarray(0, PART_BYTES));
  fake.arm('abort_5xx');
  await command(a, 'abort', orphan, {}, 503);
  assert.equal(await reserved(), size);
  const beforeSweep = fake.storedBytes();
  assert.equal(beforeSweep.parts, PART_BYTES);
  await db.prepare('UPDATE drive_entries SET purge_attempt_at = ? WHERE id = ?').bind(Date.now(), orphan).run();
  await sweep();
  const settled = fake.storedBytes();
  assert.deepEqual(settled, { objects: (baseline ? 3 : 2) * size, parts: 0 });
  const memberUsage = db.prepare(`
    SELECT u.bytes FROM drive_usage u JOIN drive_entries e USING (account_id)
    WHERE e.id = ? AND e.name = ?
  `);
  assert.equal(await memberUsage.bind(first, 'First.bin').first('bytes'), 2 * size);
  assert.equal(await memberUsage.bind(first, 'Other.bin').first('bytes'), size);
  assert.equal(await reserved(), 0);

  await action('trash', first);
  await verify(a, '/api/download/' + first, 404);
  await verify(a, '/api/download/' + copy);
  assert.equal(await stored(), 3 * size);
  const manifest = await a('/api/export');
  assert.equal(manifest.status, 200);
  const { entries } = await manifest.json();
  assert.deepEqual(new Set(entries.map(({ id }) => id)), new Set([first, copy]));
  for (const { download } of entries) await verify(a, download);
  await action('restore', first);
  await verify(a, '/api/download/' + first);
  await action('trash', first);
  const ageTrash = () => db.prepare('UPDATE drive_entries SET trashed_at = ? WHERE trash_root IS NOT NULL')
    .bind(Date.now() - retention - 1).run();
  await ageTrash();
  await sweep();
  assert.equal(await key(first, 'First.bin'), null);
  assert.equal(await stored(), 2 * size);
  await verify(a, '/api/download/' + copy);
  await verify(b, '/api/download/' + first);
  await action('trash', copy);
  await ageTrash();
  fake.arm('delete_5xx');
  await sweep('exception');
  assert.equal(await stored(), 2 * size, 'A failed last-reference delete must keep its usage');
  const replacement = randomUUID();
  await upload(a, replacement, 'Replacement.bin', bytes);
  assert.notEqual(await key(copy, 'Copy.bin'), await key(replacement, 'Replacement.bin'));
  await sweep();
  assert.equal(await stored(), 2 * size);
  assert.deepEqual(fake.storedBytes(), { objects: 2 * size, parts: 0 });
  await verify(a, '/api/download/' + replacement);
  await verify(b, '/api/download/' + first);
  await action('trash', replacement);
  await ageTrash();
  await sweep();

  const twinA = randomUUID();
  const twinB = randomUUID();
  const distinct = randomUUID();
  // The same first part, so reuse must compare every part.
  const twin = Buffer.concat([Buffer.alloc(PART_BYTES, 0x63), Buffer.from('synthetic bytes')]);
  const other = Buffer.concat([Buffer.alloc(PART_BYTES, 0x63), Buffer.from('different bytes')]);
  assert.equal(twin.length, other.length);
  await Promise.all([stage(a, twinA, 'Twin A.bin', twin), stage(a, twinB, 'Twin B.bin', twin)]);
  await Promise.all([finish(a, twinA), finish(a, twinB)]);
  await upload(a, distinct, 'Distinct bytes.bin', other);
  const object = await key(twinA, 'Twin A.bin');
  if (!baseline) assert.equal(object, await key(twinB, 'Twin B.bin'));
  assert.notEqual(object, await key(distinct, 'Distinct bytes.bin'));
  await verify(a, '/api/download/' + twinA, 200, twin);
  await verify(a, '/api/download/' + twinB, 200, twin);
  await verify(a, '/api/download/' + distinct, 200, other);
  for (const id of [twinA, twinB, distinct]) await action('trash', id);
  await ageTrash();
  await sweep();
  assert.equal(await stored(), size);
  assert.deepEqual(fake.storedBytes(), { objects: size, parts: 0 });

  console.log(JSON.stringify({ baseline, beforeSweep, settled, derivatives: 0, logicalBytes: 3 * size, reservedBytes: 0 }));
}
