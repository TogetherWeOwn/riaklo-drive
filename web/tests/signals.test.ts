import assert from 'node:assert/strict';
import { test } from 'node:test';
import { measuredDownload, Signals } from '../src/lib/server/signals.ts';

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
