const BYTES_PER_GB = 1_000_000_000;

const actions = new Set(['signIn', 'signOut', 'folder', 'rename', 'move', 'delete', 'discard', 'trash', 'restore', 'close']);

// Only fixed labels reach Analytics Engine. Never pass a request URL or IDs.
export function routeLabel(request: Request) {
  const url = new URL(request.url);
  if ((url.pathname === '/' || url.pathname === '/data') && request.method === 'POST') {
    const action = url.searchParams.keys().next().value?.slice(1);
    if (action && actions.has(action)) return `/actions/${action}`;
  }
  if (url.pathname === '/' || url.pathname === '/__data.json') return '/';
  if (url.pathname === '/data/__data.json') return '/data';
  if (url.pathname === '/search/__data.json') return '/search';
  if (['/health', '/data', '/search', '/api/search', '/api/upload', '/api/export', '/api/export/download'].includes(url.pathname)) return url.pathname;
  if (/^\/api\/upload\/[^/]+\/[^/]+$/.test(url.pathname)) return '/api/upload/:id/:part';
  if (/^\/api\/download\/[^/]+$/.test(url.pathname)) return '/api/download/:id';
  if (/^\/api\/view\/[^/]+$/.test(url.pathname)) return '/api/view/:id';
  if (/^\/view\/[^/]+$/.test(url.pathname)) return '/view/:id';
  return '/other';
}

type Metric = 'request' | 'worker' | 'sign_in' | 'activation' | 'listing' | 'search' | 'upload' | 'download' | 'd1' | 'stored';

export class Signals {
  private readonly dataset?: AnalyticsEngineDataset;

  constructor(dataset?: AnalyticsEngineDataset) {
    this.dataset = dataset;
  }

  private write(metric: Metric, label: string, outcome: string, ...values: number[]) {
    try {
      this.dataset?.writeDataPoint({ indexes: [metric], blobs: [label, outcome], doubles: values });
    } catch {
      // Analytics is best effort. A binding failure must never change a member operation.
    }
  }

  request(route: string, signedIn: boolean, status: number, duration: number) {
    this.write('request', route, signedIn ? 'signed_in' : 'public', status, duration);
  }

  worker(role: 'web' | 'api', outcome: string, cpu: number, wall: number, status: number) {
    this.write('worker', role, outcome, cpu, wall, status);
  }

  signIn(outcome: 'attempt' | 'session' | 'redirect' | 'existing') {
    this.write('sign_in', '', outcome);
  }

  activation() {
    this.write('activation', '', 'first_upload');
  }

  listing(outcome: 'ok' | 'error', duration: number) {
    this.write('listing', '', outcome, duration);
  }

  search(outcome: 'ok' | 'error', duration: number) {
    this.write('search', '', outcome, duration);
  }

  upload(outcome: 'started' | 'completed' | 'cancelled' | 'expired', bytes = 0) {
    this.write('upload', '', outcome, bytes / BYTES_PER_GB);
  }

  download(kind: 'file' | 'export', outcome: 'ok' | 'error' | 'cancelled', bytes: number, firstByte: number, elapsed: number) {
    this.write('download', kind, outcome, bytes / BYTES_PER_GB, firstByte, elapsed);
  }

  d1(meta: D1Meta) {
    this.write('d1', '', '', meta.rows_read ?? 0, meta.rows_written ?? 0);
  }

  stored(bytes: number) {
    this.write('stored', '', '', bytes / BYTES_PER_GB);
  }
}

// Count bytes as they flow without buffering a second copy of the object.
// A disconnect and a storage stream error are distinct from a full transfer.
export function measuredDownload(body: ReadableStream<Uint8Array> | null, expected: number, start: number, signals: Signals, kind: 'file' | 'export') {
  let bytes = 0;
  let firstByte = -1;
  let finished = false;
  const report = (outcome: 'ok' | 'error' | 'cancelled') => {
    if (finished) return;
    finished = true;
    const elapsed = Date.now() - start;
    signals.download(kind, outcome, bytes, firstByte < 0 && outcome === 'ok' ? elapsed : firstByte, elapsed);
  };
  if (!body) {
    report(expected === 0 ? 'ok' : 'error');
    return null;
  }
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let chunk;
      try {
        chunk = await reader.read();
      } catch (error) {
        report('error');
        throw error;
      }
      if (chunk.done) {
        report(bytes === expected ? 'ok' : 'error');
        controller.close();
        return;
      }
      if (firstByte < 0) firstByte = Date.now() - start;
      bytes += chunk.value.byteLength;
      if (bytes > expected) {
        const error = new Error('Storage download exceeded its expected length');
        report('error');
        controller.error(error);
        await reader.cancel(error).catch(() => {});
        return;
      }
      controller.enqueue(chunk.value);
    },
    async cancel(reason) {
      report('cancelled');
      await reader.cancel(reason);
    }
  });
}
