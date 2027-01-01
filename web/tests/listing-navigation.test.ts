import assert from 'node:assert/strict';
import test from 'node:test';
import { listingNavigation } from '../src/lib/listing-navigation.ts';
import { uploadFile, UploadError, type UploadAttempt } from '../src/lib/upload.ts';

const root = new URL('http://127.0.0.1/?after=page');
const folder = new URL('http://127.0.0.1/?folder=plans');
const loaded = (name: string) => ({ type: 'loaded' as const, status: 200, data: { workspace: name } });

for (const first of ['folder', 'refresh'] as const) {
  test(`an in-flight ${first} load leaves one folder request and the same file available to retry`, async () => {
    let url = root.href;
    let data = loaded('My files').data;
    let cached: string | undefined;
    let selection: UploadAttempt | undefined = {
      file: new File(['abc'], 'Selection.txt'), id: 'selection', parent: null, sent: 0
    };
    const calls: string[] = [];
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const navigation = listingNavigation({
      current: () => ({ url, data }),
      async preload(destination) {
        cached = destination.href;
        const refresh = destination.searchParams.has('refresh');
        const task = refresh ? 'refresh' : 'folder';
        calls.push(task);
        if (task === first) {
          started.resolve();
          await release.promise;
        }
        if (!refresh) return loaded('Plans');
        assert.equal(destination.searchParams.get('folder'), first === 'folder' ? 'plans' : null);
        assert.equal(destination.searchParams.get('after'), first === 'refresh' ? 'page' : null);
        return loaded(first === 'folder' ? 'Plans (fresh)' : 'My files (fresh)');
      },
      show: (fresh) => { data = fresh; },
      async goto(destination) {
        calls.push('goto');
        // The second folder request would fail and replace the page holding the selection.
        if (cached !== destination.href) {
          selection = undefined;
          return;
        }
        url = destination.href;
        data = loaded('Plans').data;
      },
      folderError: assert.fail
    });
    const original = selection;
    const sent: { path: string; body: string }[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      const path = String(input);
      if (init?.method === 'POST') {
        const payload = JSON.parse(String(init.body));
        sent.push({ path, body: payload.operation });
        assert.equal(payload.id, original.id);
        return Response.json(payload.operation === 'start'
          ? { id: original.id, partBytes: 3 } : { name: original.file.name });
      }
      assert.ok(init?.body instanceof Blob);
      sent.push({ path, body: await init.body.text() });
      if (sent.length === 2) throw new TypeError('Connection lost');
      return Response.json(null);
    };
    await assert.rejects(uploadFile(original, () => {}, fetcher), (error) =>
      error instanceof UploadError && error.step === 'transfer' && error.status === 0);

    navigation.deferRefresh();
    const run = { folder: () => navigation.openFolder(folder), refresh: () => navigation.reconnect() };
    const initial = run[first]();
    await started.promise;
    const next = run[first === 'folder' ? 'refresh' : 'folder']();
    await Promise.resolve();
    const callsBeforeRelease = calls.slice();
    release.resolve();
    await Promise.all([initial, next]);

    assert.deepEqual(callsBeforeRelease, [first]);
    assert.deepEqual(calls, first === 'folder' ? ['folder', 'goto', 'refresh'] : ['refresh', 'folder', 'goto']);
    assert.equal(url, folder.href);
    assert.equal(data.workspace, first === 'folder' ? 'Plans (fresh)' : 'Plans');
    assert.equal(selection, original);
    assert.equal((await uploadFile(selection, () => {}, fetcher)).name, 'Selection.txt');
    assert.deepEqual(sent, [
      { path: '/api/upload', body: 'start' },
      { path: '/api/upload/selection/1', body: 'abc' },
      { path: '/api/upload/selection/1', body: 'abc' },
      { path: '/api/upload', body: 'complete' }
    ]);
  });
}

test('a failed folder preload leaves the current listing available for a pending refresh', async () => {
  let data = loaded('My files').data;
  const errors: (string | undefined)[] = [];
  const navigation = listingNavigation({
    current: () => ({ url: root.href, data }),
    async preload(url) {
      if (url.searchParams.has('refresh')) return loaded('My files (fresh)');
      return { type: 'error', error: { requestId: 'fixture-folder-error' } };
    },
    show: (fresh) => { data = fresh; },
    goto: async () => assert.fail('Failed folder was opened'),
    folderError: (requestId) => errors.push(requestId)
  });
  navigation.deferRefresh();
  await Promise.all([navigation.openFolder(folder), navigation.reconnect()]);
  assert.deepEqual(errors, ['fixture-folder-error']);
  assert.equal(data.workspace, 'My files (fresh)');
});

test('reconnect retries errors and redirects until it can show a fresh workspace', async () => {
  let data: { workspace: string | null } = loaded('My files').data;
  const original = data;
  const responses = [
    { type: 'error' as const },
    { type: 'redirect' as const },
    { type: 'loaded' as const, status: 200, data: { workspace: null } },
    loaded('My files (fresh)')
  ];
  const requests: string[] = [];
  const navigation = listingNavigation<typeof data>({
    current: () => ({ url: root.href, data }),
    async preload(url) {
      requests.push(url.href);
      const response = responses.shift();
      assert.ok(response);
      return response;
    },
    show: (fresh) => { data = fresh; },
    goto: async () => assert.fail('Refresh navigated away'),
    folderError: assert.fail
  });
  navigation.deferRefresh();
  for (let failure = 0; failure < 3; failure++) {
    await navigation.reconnect();
    assert.equal(data, original);
  }
  await navigation.reconnect();
  await navigation.reconnect();
  assert.equal(data.workspace, 'My files (fresh)');
  assert.equal(requests.length, 4);
  assert.equal(new Set(requests).size, 4);
});

test('history can supersede a stalled folder without allowing a late response to navigate', async () => {
  const started = Promise.withResolvers<void>();
  const stalled = Promise.withResolvers<ReturnType<typeof loaded>>();
  const visits: string[] = [];
  const navigation = listingNavigation({
    current: () => ({ url: root.href, data: loaded('My files').data }),
    async preload(url) {
      if (url === folder) {
        started.resolve();
        return stalled.promise;
      }
      return loaded('Previous');
    },
    show: () => assert.fail('Unexpected refresh'),
    goto: async () => assert.fail('Superseded folder opened'),
    folderError: assert.fail
  });
  const pending = navigation.openFolder(folder);
  await started.promise;
  await navigation.openFolder(new URL('/?folder=previous', root), async () => { visits.push('Previous'); });
  stalled.resolve(loaded('Plans'));
  await pending;
  assert.deepEqual(visits, ['Previous']);
});
