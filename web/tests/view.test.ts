import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { downloadEtag, fileHeaders } from '../src/lib/server/download.ts';
import { Library } from '../src/lib/server/library.ts';
import { serveLibraryFile, type LibrarySession } from '../src/lib/server/library-file.ts';
import { loadViewer } from '../src/lib/server/viewer.ts';
import { canView } from '../src/lib/view-names.ts';
import {
  allowViewerSources, inlineHeaders, readableText, sealInlineView, viewable, viewPolicy, VIEW_TEXT_LIMIT
} from '../src/lib/view.ts';

const memberA = '4fb28b99-fb58-4396-8ca6-cc8450dee650';
const memberB = 'cf4ecb1b-6812-4244-a299-fcb65f6762db';
const schema = ['0001_library', '0002_transfers', '0003_lifecycle', '0004_activation', '0005_abuse', '0007_beta_enrollment', '0012_content_reuse'].map((migration) =>
  readFileSync(new URL(`../migrations/${migration}.sql`, import.meta.url), 'utf8')
).join('\n');
const encoder = new TextEncoder();

// --- The type allow-list -------------------------------------------------------

test('only allow-listed extensions are viewable and each maps to a fixed type', () => {
  const expected: Record<string, [string, string]> = {
    'photo.png': ['image', 'image/png'], 'photo.JPG': ['image', 'image/jpeg'], 'photo.jpeg': ['image', 'image/jpeg'],
    'anim.gif': ['image', 'image/gif'], 'pic.webp': ['image', 'image/webp'], 'pic.avif': ['image', 'image/avif'],
    'report.pdf': ['pdf', 'application/pdf'], 'REPORT.PDF': ['pdf', 'application/pdf'],
    'notes.txt': ['text', 'text/plain; charset=utf-8'], 'readme.md': ['text', 'text/plain; charset=utf-8'],
    'data.csv': ['text', 'text/plain; charset=utf-8'], 'conf.json': ['text', 'text/plain; charset=utf-8'],
    'song.mp3': ['audio', 'audio/mpeg'], 'song.m4a': ['audio', 'audio/mp4'], 'clip.flac': ['audio', 'audio/flac'],
    'movie.mp4': ['video', 'video/mp4'], 'movie.webm': ['video', 'video/webm'], 'movie.mov': ['video', 'video/quicktime']
  };
  for (const [name, [kind, type]] of Object.entries(expected)) {
    assert.deepEqual(viewable(name), { kind, type }, name);
  }
});

test('HTML, SVG, XML, scripts and unknown or missing extensions are never viewable', () => {
  for (const name of [
    'page.html', 'page.HTM', 'page.xhtml', 'logo.svg', 'logo.SVGZ', 'feed.xml', 'style.css', 'app.js', 'app.mjs',
    'shell.sh', 'run.exe', 'doc.docx', 'archive.zip', 'x.php', 'x.swf', 'x.mht', 'x.hta', 'Makefile', 'noextension',
    '.png', 'trailingdot.png.', 'photo.png ', 'photo.png.html', 'photo.svg.png.svg', 'a.png/../b.html', '', '.'
  ]) {
    assert.equal(viewable(name), null, JSON.stringify(name));
  }
  // The final extension decides, so a harmless prefix cannot unlock a risky file.
  assert.deepEqual(viewable('archive.html.png')?.kind, 'image');
  assert.equal(viewable('photo.png.html'), null);
});

test('the file list pattern matches the allow-list exactly', () => {
  const names = ['a.png', 'a.JPEG', 'a.pdf', 'a.md', 'a.yml', 'a.yaml', 'a.opus', 'a.mov', 'a.html', 'a.svg', 'a.svgz', 'a.xml',
    'a.js', 'a', '.png', 'a.png.', 'a.png ', 'a.png.html', 'a.zip', 'a.jpg.exe', 'a.m4a', 'a.weba', 'a.tiff', 'a.bmp'];
  for (const name of names) assert.equal(canView(name), viewable(name) !== null, name);
  for (const ext of ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'pdf', 'txt', 'text', 'md', 'markdown', 'log', 'csv', 'tsv', 'json', 'yaml',
    'yml', 'mp3', 'm4a', 'aac', 'wav', 'ogg', 'oga', 'opus', 'flac', 'weba', 'mp4', 'm4v', 'webm', 'ogv', 'mov']) {
    assert.equal(canView('file.' + ext), true, ext);
  }
});

test('the served types can never be scripted documents', () => {
  const served = new Set<string>();
  for (const ext of ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'pdf', 'txt', 'text', 'md', 'markdown', 'log', 'csv', 'tsv',
    'json', 'yaml', 'yml', 'mp3', 'm4a', 'aac', 'wav', 'ogg', 'oga', 'opus', 'flac', 'weba', 'mp4', 'm4v', 'webm', 'ogv', 'mov']) {
    const view = viewable('file.' + ext);
    assert.ok(view, ext);
    served.add(view.type.split(';')[0]);
  }
  for (const type of served) {
    assert.match(type, /^(image\/(png|jpeg|gif|webp|avif)|application\/pdf|text\/plain|audio\/[a-z0-9]+|video\/[a-z0-9]+)$/);
    assert.doesNotMatch(type, /html|svg|xml|javascript|ecmascript|json/);
  }
});

// --- Response headers ----------------------------------------------------------

test('an inline response names its fixed type, disposition, nosniff and a sealed policy', () => {
  const png = viewable('Café photo.png')!;
  const headers = inlineHeaders('Café photo.png', png);
  assert.equal(headers['content-type'], 'image/png');
  assert.equal(headers['content-disposition'], "inline; filename*=UTF-8''Caf%C3%A9%20photo.png");
  assert.equal(headers['x-content-type-options'], 'nosniff');
  assert.equal(headers['x-frame-options'], 'DENY');
  for (const kind of ['image', 'text', 'audio', 'video'] as const) {
    const policy = viewPolicy(kind);
    assert.match(policy, /^default-src 'none'; /);
    assert.match(policy, /frame-ancestors 'none'/);
    assert.doesNotMatch(policy, /script-src|unsafe-eval|object-src 'self'/);
  }
  assert.match(viewPolicy('image'), /; sandbox$/);
  assert.match(viewPolicy('text'), /; sandbox$/);
  // A sandboxed media document fails its own CORS check, so media may load only itself.
  assert.match(viewPolicy('audio'), /media-src 'self'/);
  assert.doesNotMatch(viewPolicy('video'), /sandbox/);
  // A PDF cannot be sandboxed in Chromium, so it loses every fetch and may only be framed by Drive.
  const pdf = viewPolicy('pdf');
  assert.doesNotMatch(pdf, /sandbox/);
  assert.match(pdf, /^default-src 'none'; /);
  assert.match(pdf, /frame-ancestors 'self'/);
  assert.equal(inlineHeaders('a.pdf', viewable('a.pdf')!)['x-frame-options'], 'SAMEORIGIN');
});

test('file headers fall back to a sandboxed attachment for HTML, SVG and unknown types', () => {
  for (const name of ['page.html', 'logo.svg', 'feed.xml', 'script.js', 'unknown.bin', 'noextension']) {
    const headers = fileHeaders(name, viewable(name));
    assert.match(headers.get('content-disposition')!, /^attachment; filename\*=UTF-8''/, name);
    assert.equal(headers.get('content-type'), 'application/octet-stream', name);
    assert.equal(headers.get('content-security-policy'), "default-src 'none'; sandbox", name);
  }
  assert.match(fileHeaders('photo.png', viewable('photo.png')).get('content-disposition')!, /^inline;/);
});

test('the inline policy is re-applied after the edge layer locks a non-HTML response', () => {
  const edge = (name: string, disposition = 'inline') => {
    const view = viewable(name);
    const headers = new Headers(view ? inlineHeaders(name, view) : fileHeaders(name));
    headers.set('content-disposition', disposition + headers.get('content-disposition')!.replace(/^[a-z]+/, ''));
    // What the shared edge layer does to any non-HTML response.
    headers.set('x-frame-options', 'DENY');
    headers.set('content-security-policy', `${headers.get('content-security-policy')}, default-src 'none'; frame-ancestors 'none'`);
    return headers;
  };
  const pdf = edge('a.pdf');
  assert.equal(sealInlineView(pdf), true);
  assert.equal(pdf.get('content-security-policy'), viewPolicy('pdf'));
  assert.equal(pdf.get('x-frame-options'), 'SAMEORIGIN');
  assert.equal(pdf.get('x-content-type-options'), 'nosniff');
  const image = edge('a.png');
  assert.equal(sealInlineView(image), true);
  assert.equal(image.get('content-security-policy'), viewPolicy('image'));
  assert.equal(image.get('x-frame-options'), 'DENY');
  // Attachments, and anything inline outside the allow-list, are left locked.
  const download = edge('a.html');
  assert.equal(sealInlineView(download), false);
  assert.match(download.get('content-security-policy')!, /frame-ancestors 'none'$/);
  const forged = new Headers({ 'content-disposition': 'inline', 'content-type': 'text/html', 'content-security-policy': 'x' });
  assert.equal(sealInlineView(forged), false);
  assert.equal(forged.get('content-security-policy'), 'x');
  const svg = new Headers({ 'content-disposition': "inline; filename*=UTF-8''a.svg", 'content-type': 'image/svg+xml' });
  assert.equal(sealInlineView(svg), false);
});

test('the viewer page may load only its own media and PDF', () => {
  const policy = allowViewerSources("default-src 'none'; img-src 'self'; script-src 'nonce-abc'; object-src 'none'");
  const directives = Object.fromEntries(policy.split('; ').map((part) => [part.split(' ')[0], part.split(' ').slice(1).join(' ')]));
  assert.equal(directives['media-src'], "'self'");
  assert.equal(directives['object-src'], "'self'");
  assert.equal(directives['default-src'], "'none'");
  assert.equal(directives['img-src'], "'self'");
  assert.equal(directives['script-src'], "'nonce-abc'");
  assert.equal(directives['frame-src'], undefined, 'only a PDF page may frame its own file');
});

test('a PDF viewer page may frame its own origin so Chromium can draw the PDF', () => {
  const base = "default-src 'none'; img-src 'self'; script-src 'nonce-abc'";
  for (const kind of ['image', 'text', 'audio', 'video'] as const) {
    assert.doesNotMatch(allowViewerSources(base, kind), /frame-src/);
  }
  const directives = Object.fromEntries(allowViewerSources(base, 'pdf').split('; ')
    .map((part) => [part.split(' ')[0], part.split(' ').slice(1).join(' ')]));
  assert.equal(directives['frame-src'], "'self'");
  assert.equal(directives['default-src'], "'none'");
  assert.equal(directives['script-src'], "'nonce-abc'");
});

test('an inline view revalidates separately from the download of the same bytes', async () => {
  const download = await downloadEtag('key', 'photo.png');
  assert.equal(download, await downloadEtag('key', 'photo.png'));
  assert.notEqual(await downloadEtag('key', 'photo.png', 'image/png'), download);
  assert.notEqual(await downloadEtag('key', 'photo.png', 'image/png'), await downloadEtag('key', 'photo.png', 'image/jpeg'));
});

// --- Text rendering ------------------------------------------------------------

test('text is decoded for display only when it is valid UTF-8 without NUL bytes', () => {
  assert.equal(readableText(encoder.encode('héllo\nwörld\n'), false), 'héllo\nwörld\n');
  assert.equal(readableText(new Uint8Array(), false), '');
  assert.equal(readableText(new Uint8Array([104, 0, 105]), false), null);
  assert.equal(readableText(new Uint8Array([0xff, 0xfe, 0x41]), false), null);
  // A cut inside a multi-byte character drops the partial character, not the whole text.
  const euro = encoder.encode('a€'); // 61 e2 82 ac
  assert.equal(readableText(euro.subarray(0, 3), true), 'a');
  assert.equal(readableText(euro.subarray(0, 2), true), 'a');
  assert.equal(readableText(euro, true), 'a€');
  assert.equal(readableText(encoder.encode('😀'.repeat(2)).subarray(0, 6), true), '😀');
  assert.equal(readableText(euro.subarray(0, 3), false), null);
});

// --- Access control and streaming through the real library queries -------------

function setup(t: TestContext) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  sqlite.exec(schema);
  const db = {
    prepare(sql: string) {
      return {
        bind(...args: Parameters<ReturnType<DatabaseSync['prepare']>['all']>) {
          return {
            all() {
              return { results: sqlite.prepare(sql).all(...args), meta: sqlite.prepare('SELECT changes() AS changes').get() };
            },
            run() { return { meta: sqlite.prepare(sql).run(...args) }; }
          };
        }
      };
    },
    async batch(statements: { all(): unknown }[]) {
      return statements.map((statement) => statement.all());
    }
  } as unknown as D1Database;
  return { a: new Library(db, memberA), b: new Library(db, memberB), sqlite };
}

const objects = new Map<string, Uint8Array>();

function stubStorage(t: TestContext) {
  objects.clear();
  // The storage Worker returns a bearer URL, which the web Worker then fetches itself.
  const service = { async fetch(url: URL | string) {
    const key = new URL(String(url)).pathname.split('/').pop()!;
    return objects.has(key) ? Response.json(`https://objects.invalid/${key}`) : new Response(null, { status: 404 });
  } } as unknown as Fetcher;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const bytes = objects.get(new URL(String(input)).pathname.slice(1));
    if (!bytes) return new Response(null, { status: 404 });
    const headers = new Headers(init?.headers);
    assert.equal(init?.cache, 'no-store');
    assert.equal(headers.get('cache-control'), 'no-store');
    const range = /^bytes=(\d+)-(\d+)$/.exec(headers.get('range') ?? '');
    if (!range) return new Response(bytes as BodyInit, { headers: { 'content-length': String(bytes.length) } });
    const [start, end] = [Number(range[1]), Number(range[2])];
    const slice = bytes.subarray(start, end + 1);
    return new Response(slice as BodyInit, {
      status: 206, headers: { 'content-length': String(slice.length), 'content-range': `bytes ${start}-${end}/${bytes.length}` }
    });
  });
  return service;
}

async function publish(library: Library, name: string, bytes: Uint8Array, parent: string | null = null) {
  const id = crypto.randomUUID();
  const key = crypto.randomUUID();
  const reserved = await library.reserve({ id, parent, name, size: bytes.length }, key);
  assert.ok(reserved.ok, JSON.stringify(reserved));
  assert.ok((await library.publish(id)).ok);
  objects.set(key, bytes);
  return id;
}

function event(service: Fetcher | undefined, path: string, init: RequestInit = {}) {
  return {
    request: new Request('https://drive.test' + path, init),
    locals: { requestId: crypto.randomUUID(), env: { DRIVE_STORAGE: service } },
    url: new URL('https://drive.test' + path)
  } as unknown as Parameters<typeof serveLibraryFile>[0];
}

const sessionFor = (files: Library, uploads = true) => ({ mode: 'library', files, uploads: uploads ? {} : undefined }) as unknown as LibrarySession;

async function refusal(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (failure) {
    const { status, body } = failure as { status: number; body: { message: string; requestId: string } };
    return { status, body };
  }
  assert.fail('The request was served');
}

test('another member cannot view or load a file they do not own', async (t) => {
  const { a, b } = setup(t);
  const service = stubStorage(t);
  const png = await publish(a, 'private.png', new Uint8Array([1, 2, 3]));
  const text = await publish(a, 'private.txt', encoder.encode('secret'));

  for (const id of [png, text]) {
    const view = event(service, `/api/view/${id}`);
    const denied = await refusal(serveLibraryFile(view, sessionFor(b), id, Date.now(), true));
    assert.equal(denied.status, 404);
    assert.equal(denied.body.requestId, view.locals.requestId);
    const page = event(service, `/view/${id}`);
    const hidden = await refusal(loadViewer(page, sessionFor(b), id));
    assert.equal(hidden.status, 404);
    assert.equal(hidden.body.requestId, page.locals.requestId);
  }
  const owner = await serveLibraryFile(event(service, `/api/view/${png}`), sessionFor(a), png, Date.now(), true);
  assert.equal(owner.status, 200);
  // A random ID, a pending upload and a malformed ID are equally missing.
  const pending = crypto.randomUUID();
  assert.ok((await a.reserve({ id: pending, parent: null, name: 'pending.png', size: 4 }, crypto.randomUUID())).ok);
  for (const id of [crypto.randomUUID(), pending]) {
    assert.equal((await refusal(serveLibraryFile(event(service, `/api/view/${id}`), sessionFor(a), id, Date.now(), true))).status, 404);
  }
  assert.equal((await refusal(loadViewer(event(service, '/view/x'), sessionFor(a), 'not-an-id'))).status, 404);
});

test('trashed, purge-pending and moderation-disabled files are missing to the viewer too', async (t) => {
  const { a, sqlite } = setup(t);
  const service = stubStorage(t);
  const ids = {
    live: await publish(a, 'live.png', new Uint8Array([1])),
    trashed: await publish(a, 'trashed.png', new Uint8Array([2])),
    purging: await publish(a, 'purging.png', new Uint8Array([3])),
    disabled: await publish(a, 'disabled.png', new Uint8Array([4]))
  };
  const accountId = (sqlite.prepare('SELECT account_id AS id FROM drive_entries WHERE id = ?').get(ids.live) as { id: string }).id;
  sqlite.prepare("UPDATE drive_entries SET trash_root = id, trashed_at = 1 WHERE id = ?").run(ids.trashed);
  sqlite.prepare('UPDATE drive_entries SET purge_attempt_at = 1 WHERE id = ?').run(ids.purging);
  sqlite.prepare("INSERT INTO drive_abuse_actions (target, account_id, target_id, disabled, actor, request_id, created_at) VALUES ('file', ?, ?, 1, 'test', 'r1', 1)")
    .run(accountId, ids.disabled);

  assert.equal((await serveLibraryFile(event(service, `/api/view/${ids.live}`), sessionFor(a), ids.live, Date.now(), true)).status, 200);
  for (const key of ['trashed', 'purging', 'disabled'] as const) {
    const id = ids[key];
    const view = event(service, `/api/view/${id}`);
    const denied = await refusal(serveLibraryFile(view, sessionFor(a), id, Date.now(), true));
    assert.equal(denied.status, 404, key);
    assert.equal(denied.body.requestId, view.locals.requestId);
    const page = event(service, `/view/${id}`);
    assert.equal((await refusal(loadViewer(page, sessionFor(a), id))).status, 404, key);
  }
});

test('an allow-listed file streams inline with its fixed type and the exact bytes', async (t) => {
  const { a } = setup(t);
  const service = stubStorage(t);
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 8, 7]);
  const id = await publish(a, 'Quarterly chart.PNG', bytes);
  const response = await serveLibraryFile(event(service, `/api/view/${id}`), sessionFor(a), id, Date.now(), true);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/png');
  assert.equal(response.headers.get('content-disposition'), "inline; filename*=UTF-8''Quarterly%20chart.PNG");
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.match(response.headers.get('content-security-policy')!, /sandbox/);
  assert.equal(response.headers.get('cache-control'), 'private, no-cache, no-transform');
  assert.equal(response.headers.get('vary'), 'Cookie');
  assert.equal(response.headers.get('accept-ranges'), 'bytes');
  assert.equal(response.headers.get('content-length'), String(bytes.length));
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);

  // The same file through the download route is still an opaque attachment.
  const download = await serveLibraryFile(event(service, `/api/download/${id}`), sessionFor(a), id, Date.now(), false);
  assert.equal(download.headers.get('content-type'), 'application/octet-stream');
  assert.match(download.headers.get('content-disposition')!, /^attachment;/);
  assert.notEqual(download.headers.get('etag'), response.headers.get('etag'));
});

test('HTML, SVG and unlisted files are forced to download even through the view route', async (t) => {
  const { a } = setup(t);
  const service = stubStorage(t);
  const hostile = encoder.encode('<script>fetch("/api/download/x")</script>');
  for (const name of ['page.html', 'page.htm', 'logo.svg', 'logo.svgz', 'feed.xml', 'app.js', 'archive.zip', 'noextension']) {
    const id = await publish(a, name, hostile);
    const response = await serveLibraryFile(event(service, `/api/view/${id}`), sessionFor(a), id, Date.now(), true);
    assert.equal(response.status, 200, name);
    assert.match(response.headers.get('content-disposition')!, /^attachment; filename\*=UTF-8''/, name);
    assert.equal(response.headers.get('content-type'), 'application/octet-stream', name);
    assert.equal(response.headers.get('content-security-policy'), "default-src 'none'; sandbox", name);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), hostile, name);
    // The viewer page sends the member to the download instead of rendering it.
    const page = event(service, `/view/${id}`);
    await assert.rejects(loadViewer(page, sessionFor(a), id), { status: 303, location: `/api/download/${id}` });
  }
});

test('ranges, HEAD and revalidation work for inline media', async (t) => {
  const { a } = setup(t);
  const service = stubStorage(t);
  const bytes = Uint8Array.from({ length: 100 }, (_, i) => i);
  const id = await publish(a, 'clip.mp4', bytes);
  const path = `/api/view/${id}`;
  const ranged = await serveLibraryFile(event(service, path, { headers: { range: 'bytes=10-19' } }), sessionFor(a), id, Date.now(), true);
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get('content-type'), 'video/mp4');
  assert.equal(ranged.headers.get('content-range'), 'bytes 10-19/100');
  assert.deepEqual(new Uint8Array(await ranged.arrayBuffer()), bytes.subarray(10, 20));
  const unsatisfiable = await serveLibraryFile(event(service, path, { headers: { range: 'bytes=100-' } }), sessionFor(a), id, Date.now(), true);
  assert.equal(unsatisfiable.status, 416);

  const head = await serveLibraryFile(event(service, path, { method: 'HEAD' }), sessionFor(a), id, Date.now(), true);
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-type'), 'video/mp4');
  assert.equal(head.headers.get('content-length'), '100');
  assert.match(head.headers.get('content-disposition')!, /^inline;/);
  const etag = head.headers.get('etag')!;
  const cached = await serveLibraryFile(event(service, path, { headers: { 'if-none-match': etag } }), sessionFor(a), id, Date.now(), true);
  assert.equal(cached.status, 304);
  // A browser merges a 304's headers into its stored copy, so the sealed policy repeats on it.
  for (const [key, value] of Object.entries(inlineHeaders('clip.mp4', viewable('clip.mp4')!))) {
    assert.equal(cached.headers.get(key), value, key);
  }
  assert.equal(sealInlineView(cached.headers), true);
  assert.equal(cached.headers.get('content-security-policy'), viewPolicy('video'));

  // A rename that changes the type changes the validator.
  assert.ok((await a.rename(id, 'clip.webm')).ok);
  const renamed = await serveLibraryFile(event(service, path, { headers: { 'if-none-match': etag } }), sessionFor(a), id, Date.now(), true);
  assert.equal(renamed.status, 200);
  assert.equal(renamed.headers.get('content-type'), 'video/webm');
});

test('the viewer page reads at most the text cap, once, from storage', async (t) => {
  const { a } = setup(t);
  const service = stubStorage(t);
  const created = await a.createFolder(null, 'Docs');
  assert.ok(created.ok);
  const folder = created.value.id;
  const small = await publish(a, 'notes.md', encoder.encode('# Title\n\nbody é\n'), folder);
  const page = await loadViewer(event(service, `/view/${small}`), sessionFor(a), small);
  assert.equal(page.kind, 'text');
  assert.equal(page.text, '# Title\n\nbody é\n');
  assert.equal(page.truncated, false);
  assert.equal(page.source, `/api/view/${small}`);
  assert.equal(page.download, `/api/download/${small}`);
  assert.equal(page.back, `/?folder=${folder}`);

  const big = encoder.encode('line of text\n'.repeat(Math.ceil((VIEW_TEXT_LIMIT * 2) / 13)));
  const large = await publish(a, 'huge.log', big);
  const fetched = t.mock.method(globalThis, 'fetch');
  const truncated = await loadViewer(event(service, `/view/${large}`), sessionFor(a), large);
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.text?.length, VIEW_TEXT_LIMIT);
  assert.equal(truncated.size, big.length);
  assert.equal(truncated.back, '/');
  assert.equal(fetched.mock.callCount(), 1);

  const binary = await publish(a, 'binary.txt', new Uint8Array([65, 0, 66]));
  assert.equal((await loadViewer(event(service, `/view/${binary}`), sessionFor(a), binary)).text, null);

  // Images, PDFs and media are never read by the page: the browser loads them from the view route.
  const image = await publish(a, 'chart.png', new Uint8Array([1, 2, 3]));
  const before = fetched.mock.callCount();
  assert.equal((await loadViewer(event(service, `/view/${image}`), sessionFor(a), image)).kind, 'image');
  assert.equal(fetched.mock.callCount(), before);
});

test('viewing needs a Drive library with storage', async (t) => {
  const { a } = setup(t);
  const service = stubStorage(t);
  const id = await publish(a, 'a.png', new Uint8Array([1]));
  const noUploads = await refusal(serveLibraryFile(event(service, `/api/view/${id}`), sessionFor(a, false), id, Date.now(), true));
  assert.equal(noUploads.status, 503);
  const noStorage = await refusal(serveLibraryFile(event(undefined, `/api/view/${id}`), sessionFor(a), id, Date.now(), true));
  assert.equal(noStorage.status, 503);
});
