import assert from 'node:assert/strict';
import { test } from 'node:test';
import { measuredDownload, routeLabel, Signals } from '../src/lib/server/signals.ts';

test('a stream longer than the object is reported as an error before writing the oversized chunk', async () => {
  const points: AnalyticsEngineDataPoint[] = [];
  const signals = new Signals({
    writeDataPoint(point) {
      assert.ok(point);
      points.push(point);
    }
  });
  let upstreamCancelled = false;
  const upstream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1]));
      controller.enqueue(new Uint8Array([2, 3]));
    },
    cancel() { upstreamCancelled = true; }
  });
  const reader = measuredDownload(upstream, 2, Date.now(), signals, 'file')!.getReader();
  assert.deepEqual(await reader.read(), { done: false, value: new Uint8Array([1]) });
  await assert.rejects(reader.read(), /exceeded its expected length/);
  assert.equal(upstreamCancelled, true);
  assert.equal(points.length, 1);
  assert.deepEqual(points[0].blobs, ['file', 'error']);
  assert.equal(points[0].doubles?.[0], 3 / 1_000_000_000);
});

test('search routes carry fixed labels and never the query', () => {
  const label = (path: string) => routeLabel(new Request('https://drive.example.test' + path));
  assert.equal(label('/search?q=tax+return'), '/search');
  assert.equal(label('/search/__data.json?q=tax+return&x-sveltekit-invalidated=01'), '/search');
  assert.equal(label('/api/search?q=tax+return&after=1.2'), '/api/search');
});

test('a search outcome records only its label, outcome and duration', () => {
  const points: AnalyticsEngineDataPoint[] = [];
  new Signals({ writeDataPoint: (point) => { points.push(point!); } }).search('ok', 12);
  assert.deepEqual(points, [{ indexes: ['search'], blobs: ['', 'ok'], doubles: [12] }]);
});

test('view routes use fixed labels that never carry a file ID', () => {
  const id = crypto.randomUUID();
  for (const [path, label] of [[`/api/view/${id}`, '/api/view/:id'], [`/view/${id}`, '/view/:id'], [`/api/download/${id}`, '/api/download/:id']]) {
    assert.equal(routeLabel(new Request('https://drive.test' + path + '?x=1')), label);
  }
  assert.equal(routeLabel(new Request(`https://drive.test/view/${id}/extra`)), '/other');
});
