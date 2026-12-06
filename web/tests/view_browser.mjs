// Prove in-browser viewing in real browsers against a local Worker or a workers.dev test site.
// It signs in through the page, uploads small synthetic files whose bytes the storage double
// keeps (FIXTURE_PROFILE=stored), opens each from the file list and checks that the browser
// itself renders, plays or seeks it. HTML and SVG must download and never run.
//
//   TRANSFER_TEST_URL=<origin> PREVIEW_KEY=... PREVIEW_SECOND_KEY=... \
//     node tests/view_browser.mjs [--browsers chromium,firefox] [--out <dir>]
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { chromium, firefox } from 'playwright';

const BASE = process.env.TRANSFER_TEST_URL?.replace(/\/$/, '');
assert.ok(BASE, 'TRANSFER_TEST_URL is required');
const local = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(BASE);
assert.ok(local || /^https:\/\/ts-[\w-]+\.[\w-]+\.workers\.dev$/.test(BASE), 'Only local Workers and workers.dev test sites are accepted');
const flag = (name, fallback) => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : fallback;
};
const OUT = flag('--out', process.env.VIEW_PROOF_DIR ?? '.svelte-kit/view-proof');
const BROWSERS = flag('--browsers', process.env.VIEW_BROWSERS ?? 'chromium').split(',');
const FIXTURES = new URL('./fixtures/view/', import.meta.url);

const SEALED = "default-src 'none'; base-uri 'none'; form-action 'none'";
const EXPECTED = {
  image: { type: 'image/png', frame: 'DENY', csp: `${SEALED}; img-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; sandbox` },
  pdf: { type: 'application/pdf', frame: 'SAMEORIGIN', csp: `${SEALED}; object-src 'none'; frame-ancestors 'self'` },
  text: { type: 'text/plain; charset=utf-8', frame: 'DENY', csp: `${SEALED}; style-src 'unsafe-inline'; frame-ancestors 'none'; sandbox` },
  audio: { type: 'audio/mpeg', frame: 'DENY', csp: `${SEALED}; media-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'` },
  video: { type: 'video/webm', frame: 'DENY', csp: `${SEALED}; media-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'` }
};
const FILES = {
  image: ['Synthetic photo.png', 'proof.png'], pdf: ['Synthetic document.pdf', 'proof.pdf'],
  text: ['Synthetic notes.md', 'proof.md'], audio: ['Synthetic tune.mp3', 'proof.mp3'],
  video: ['Synthetic clip.webm', 'proof.webm'], html: ['Synthetic page.html', 'proof.html'],
  svg: ['Synthetic logo.svg', 'proof.svg'], disguised: ['Synthetic disguised.png', 'proof.html']
};

const bytesOf = Object.fromEntries(await Promise.all(Object.entries(FILES).map(async ([key, [, file]]) =>
  [key, await readFile(new URL(file, FIXTURES))])));
await mkdir(OUT, { recursive: true });

const summary = { base: BASE, browsers: {} };
const failures = [];

async function signIn(page, key) {
  await page.goto(BASE + '/');
  await page.locator('#preview-key').fill(key);
  await page.locator('#preview-key').press('Enter');
  await page.getByRole('button', { name: 'Sign out' }).first().waitFor({ timeout: 20_000 });
}

async function upload(context, name, data) {
  const id = randomUUID();
  const command = async (operation, fields) => {
    const response = await context.request.post(BASE + '/api/upload', {
      headers: { origin: BASE, accept: 'application/json' }, data: { operation, id, ...fields }
    });
    assert.equal(response.status(), 200, `${operation} ${name}: ${response.status()} ${await response.text()}`);
    return response.json();
  };
  await command('start', { parent: null, name, size: data.length });
  const part = await context.request.put(`${BASE}/api/upload/${id}/1`, {
    headers: { origin: BASE, 'content-type': 'application/octet-stream' }, data
  });
  assert.equal(part.status(), 200, `part ${name}: ${part.status()}`);
  assert.equal((await command('complete', {})).size, data.length);
  return id;
}

async function check(label, results, action) {
  try {
    const detail = await action();
    results[label] = { ok: true, ...(detail ?? {}) };
  } catch (error) {
    results[label] = { ok: false, error: String(error?.message ?? error).split('\n').slice(0, 6).join(' | ') };
    failures.push(`${label}: ${results[label].error}`);
  }
}

// Collect every /api/view response the browser saw, its request Range and any CSP report.
function watch(page) {
  const target = page.context();
  const seen = { responses: [], violations: [], consoleErrors: [] };
  target.on('response', async (response) => {
    const url = new URL(response.url());
    if (!url.pathname.startsWith('/api/view/') && !url.pathname.startsWith('/view/')) return;
    seen.responses.push({
      path: url.pathname, status: response.status(), headers: response.headers(),
      range: response.request().headers().range ?? null, type: response.request().resourceType()
    });
  });
  page.on('console', (message) => {
    if (message.type() === 'error') seen.consoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => seen.consoleErrors.push(String(error)));
  return seen;
}

const violations = (page) => page.evaluate(() => window.__violations ?? []);
const reset = (seen) => { seen.responses.length = 0; seen.violations.length = 0; seen.consoleErrors.length = 0; };

// A rendered PDF page is mostly white on a grey or dark viewer, a blank or failed frame is not.
async function brightFraction(page, png) {
  const probe = await page.context().newPage();
  try {
    return await probe.evaluate(async (b64) => {
      const image = new Image();
      await new Promise((resolve, reject) => { image.onload = resolve; image.onerror = reject; image.src = 'data:image/png;base64,' + b64; });
      const canvas = document.createElement('canvas');
      canvas.width = image.width; canvas.height = image.height;
      const context = canvas.getContext('2d');
      context.drawImage(image, 0, 0);
      const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
      let white = 0; let dark = 0;
      for (let at = 0; at < data.length; at += 4) {
        const level = (data[at] + data[at + 1] + data[at + 2]) / 3;
        if (level > 235) white++; else if (level < 90) dark++;
      }
      return { white: white / (data.length / 4), dark: dark / (data.length / 4) };
    }, png.toString('base64'));
  } finally { await probe.close(); }
}

function assertHeaders(key, response) {
  const want = EXPECTED[key];
  const headers = response.headers;
  assert.equal(headers['content-type'], want.type, `${key} content-type`);
  assert.match(headers['content-disposition'] ?? '', /^inline; filename\*=UTF-8''/, `${key} content-disposition`);
  assert.equal(headers['x-content-type-options'], 'nosniff', `${key} nosniff`);
  assert.equal(headers['content-security-policy'], want.csp, `${key} csp`);
  assert.equal(headers['x-frame-options'], want.frame, `${key} x-frame-options`);
  assert.ok(headers['x-request-id'], `${key} request id`);
}

function assertRanges(seen, id, label) {
  const media = seen.responses.filter((response) => response.path === `/api/view/${id}`);
  assert.ok(media.length > 0, `${label}: the browser never fetched the file`);
  const ranged = media.filter((response) => response.range);
  assert.ok(ranged.length > 0, `${label}: the browser sent no Range request`);
  for (const response of ranged) {
    if (response.status === 206) {
      assert.match(response.headers['content-range'] ?? '', /^bytes \d+-\d+\/\d+$/, `${label}: 206 without Content-Range`);
      assertHeaders(label, response);
    } else {
      assert.ok([200, 304].includes(response.status), `${label}: Range request answered ${response.status}`);
    }
  }
  return { requests: media.map((response) => `${response.status} ${response.range ?? 'no range'}`) };
}

async function openFromList(page, id) {
  await page.goto(BASE + '/');
  const link = page.locator(`a[href="/view/${id}"]`);
  await link.first().waitFor({ timeout: 20_000 });
  await Promise.all([page.waitForURL(`**/view/${id}`), link.first().click()]);
  await page.locator('.viewer-stage').waitFor();
}

async function proveBrowser(name, launcher, shared) {
  const results = {};
  summary.browsers[name] = results;
  const browser = await launcher();
  const context = await browser.newContext({ viewport: { width: 1100, height: 800 } });
  await context.addInitScript(() => {
    window.__violations = [];
    document.addEventListener('securitypolicyviolation', (event) =>
      window.__violations.push(`${event.violatedDirective} ${event.blockedURI}`));
  });
  const page = await context.newPage();
  const seen = watch(page);
  await signIn(page, process.env.PREVIEW_KEY);
  if (!shared.ids) {
    shared.ids = {};
    for (const [key, [fileName]] of Object.entries(FILES)) shared.ids[key] = await upload(context, fileName, bytesOf[key]);
  }
  const { ids } = shared;

  await check('headers', results, async () => {
    for (const key of Object.keys(EXPECTED)) {
      const response = await context.request.get(`${BASE}/api/view/${ids[key]}`, { headers: { accept: '*/*' } });
      assert.equal(response.status(), 200, key);
      assertHeaders(key, { headers: response.headers() });
      assert.equal(response.headers()['accept-ranges'], 'bytes', key);
      assert.equal((await response.body()).length, bytesOf[key].length, `${key} length`);
    }
    const partial = await context.request.get(`${BASE}/api/view/${ids.video}`, { headers: { range: 'bytes=100-199' } });
    assert.equal(partial.status(), 206);
    assert.equal(partial.headers()['content-range'], `bytes 100-199/${bytesOf.video.length}`);
    assert.deepEqual(await partial.body(), bytesOf.video.subarray(100, 200));
    const tail = await context.request.get(`${BASE}/api/view/${ids.audio}`, { headers: { range: 'bytes=-500' } });
    assert.ok([200, 206].includes(tail.status()), `suffix range answered ${tail.status()}`);
    const beyond = await context.request.get(`${BASE}/api/view/${ids.video}`, { headers: { range: `bytes=${bytesOf.video.length + 10}-` } });
    assert.equal(beyond.status(), 416);
    return { types: Object.keys(EXPECTED).length, suffix: tail.status() };
  });

  await check('image', results, async () => {
    reset(seen);
    await openFromList(page, ids.image);
    const frame = await page.locator('.viewer-stage img').evaluate(async (image) => {
      await image.decode();
      return { complete: image.complete, width: image.naturalWidth, height: image.naturalHeight };
    });
    assert.deepEqual(frame, { complete: true, width: 320, height: 200 });
    const document = seen.responses.find((response) => response.path === `/api/view/${ids.image}`);
    assertHeaders('image', document);
    assert.deepEqual(await violations(page), [], 'CSP violations on the viewer page');
    await page.screenshot({ path: `${OUT}/${name}-image.png` });
    return frame;
  });

  await check('text', results, async () => {
    reset(seen);
    await openFromList(page, ids.text);
    const shown = await page.locator('pre.viewer-text').textContent();
    assert.equal(shown, bytesOf.text.toString('utf8'));
    assert.equal(await page.locator('pre.viewer-text b').count(), 0, 'Markup in a text file must stay text');
    assert.deepEqual(await violations(page), []);
    await page.screenshot({ path: `${OUT}/${name}-text.png` });
    // The raw bytes also open as a document of their own.
    const raw = await page.goto(`${BASE}/api/view/${ids.text}`);
    assertHeaders('text', { headers: raw.headers() });
    assert.equal(await page.evaluate(() => document.contentType), 'text/plain');
    return { chars: shown.length };
  });

  await check('audio', results, async () => {
    reset(seen);
    await openFromList(page, ids.audio);
    const state = await page.locator('.viewer-stage audio').evaluate(async (audio) => {
      const limit = (promise, label) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(label + ' timed out')), 10_000))]);
      if (audio.readyState < 1) await limit(new Promise((resolve, reject) => {
        audio.onloadedmetadata = resolve; audio.onerror = () => reject(new Error('audio error ' + audio.error?.code));
      }), 'audio metadata');
      const before = audio.duration;
      audio.currentTime = 3.5;
      await limit(new Promise((resolve) => { audio.onseeked = resolve; }), 'audio seek');
      const seeked = audio.currentTime;
      // A CI box has no sound card, so a real playback would end in a sink error. Muted is still decoded.
      audio.muted = true;
      await audio.play();
      await limit(new Promise((resolve) => { audio.ontimeupdate = () => audio.currentTime > seeked + 0.4 && resolve(); }), 'audio playback');
      const advanced = audio.currentTime;
      audio.pause();
      return { duration: before, seeked, advanced, error: audio.error?.code ?? null };
    });
    assert.ok(Math.abs(state.duration - 6) < 0.6, `duration ${state.duration}`);
    assert.ok(Math.abs(state.seeked - 3.5) < 0.3, `seeked to ${state.seeked}`);
    assert.ok(state.advanced > state.seeked + 0.4 && state.error === null, JSON.stringify(state));
    const ranges = assertRanges(seen, ids.audio, 'audio');
    assert.deepEqual(await violations(page), []);
    await page.screenshot({ path: `${OUT}/${name}-audio.png` });
    return { ...state, ...ranges };
  });

  await check('video', results, async () => {
    reset(seen);
    await openFromList(page, ids.video);
    const state = await page.locator('.viewer-stage video').evaluate(async (video) => {
      const limit = (promise, label) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(label + ' timed out')), 10_000))]);
      if (video.readyState < 1) await limit(new Promise((resolve, reject) => {
        video.onloadedmetadata = resolve; video.onerror = () => reject(new Error('video error ' + video.error?.code));
      }), 'video metadata');
      const info = { duration: video.duration, width: video.videoWidth, height: video.videoHeight };
      video.currentTime = 5;
      await limit(new Promise((resolve) => { video.onseeked = resolve; }), 'video seek');
      info.seeked = video.currentTime;
      video.muted = true;
      await video.play();
      await limit(new Promise((resolve) => { video.ontimeupdate = () => video.currentTime > info.seeked + 0.4 && resolve(); }), 'video playback');
      info.advanced = video.currentTime;
      video.pause();
      const canvas = document.createElement('canvas');
      canvas.width = 32; canvas.height = 24;
      canvas.getContext('2d').drawImage(video, 0, 0, 32, 24);
      const pixels = canvas.getContext('2d').getImageData(0, 0, 32, 24).data;
      info.colors = new Set(Array.from({ length: 32 * 24 }, (_, at) => pixels.slice(at * 4, at * 4 + 3).join(','))).size;
      info.error = video.error?.code ?? null;
      return info;
    });
    assert.ok(Math.abs(state.duration - 8) < 0.6 && state.width === 320 && state.height === 240, JSON.stringify(state));
    assert.ok(Math.abs(state.seeked - 5) < 0.3 && state.advanced > state.seeked + 0.4 && state.error === null, JSON.stringify(state));
    assert.ok(state.colors > 20, `the frame after the seek is blank (${state.colors} colours)`);
    const ranges = assertRanges(seen, ids.video, 'video');
    assert.deepEqual(await violations(page), []);
    await page.screenshot({ path: `${OUT}/${name}-video.png` });
    return { ...state, ...ranges };
  });

  await check('pdf', results, async () => {
    reset(seen);
    await openFromList(page, ids.pdf);
    const object = page.locator('.viewer-stage object');
    await object.waitFor();
    let bright;
    const shot = `${OUT}/${name}-pdf.png`;
    for (let attempt = 0; attempt < 20; attempt++) {
      await page.waitForTimeout(500);
      bright = await brightFraction(page, await object.screenshot({ path: shot }));
      if (bright.white > 0.03 && bright.white < 0.95) break;
    }
    await page.screenshot({ path: `${OUT}/${name}-pdf-page.png` });
    const response = seen.responses.find((entry) => entry.path === `/api/view/${ids.pdf}`);
    assert.ok(response, 'the browser never fetched the PDF');
    // Chromium hands a PDF to its viewer and reports only the frame policy of that response, so the
    // full header set is checked on a direct request below, as for every other type.
    assert.equal(response.headers['content-type'], 'application/pdf');
    assert.match(response.headers['content-security-policy'] ?? '', /frame-ancestors 'self'/);
    // The page background counts as white, so an empty or blocked frame scores about 1.0. A drawn
    // viewer has toolbars, margins or a grey backdrop around the page as well.
    assert.ok(bright.white > 0.03 && bright.white < 0.95, `the PDF area never showed a page (white ${bright.white.toFixed(3)}, dark ${bright.dark.toFixed(3)})`);
    assert.deepEqual(await violations(page), []);
    const viewerFrames = page.frames().map((frame) => frame.url()).filter((url) => /^(chrome-extension|resource):/.test(url) || url.includes('pdf'));
    return { bright, viewerFrames: viewerFrames.length, violations: await violations(page) };
  });

  // HTML and SVG must download and never render or run.
  for (const key of ['html', 'svg']) {
    await check(key, results, async () => {
      await page.goto(BASE + '/');
      const marker = await page.evaluate(() => { window.__executed = 'no'; return document.title; });
      for (const route of [`/view/${ids[key]}`, `/api/view/${ids[key]}`, `/api/download/${ids[key]}`]) {
        const [download] = await Promise.all([
          page.waitForEvent('download', { timeout: 15_000 }),
          page.goto(BASE + route).catch((error) => {
            if (!/Download is starting/.test(String(error))) throw error;
          })
        ]);
        assert.equal(download.suggestedFilename(), FILES[key][0], route);
        const path = await download.path();
        assert.deepEqual(await readFile(path), bytesOf[key], `${route}: downloaded bytes differ`);
      }
      assert.equal(await page.evaluate(() => window.__executed), 'no', 'script ran in the app page');
      const listing = await (await context.request.get(BASE + '/', { headers: { accept: 'text/html' } })).text();
      assert.ok(!listing.includes(`href="/view/${ids[key]}"`), 'the list offers Open for a download-only file');
      return { downloads: 3, marker };
    });
  }

  // Bytes that are HTML under an allow-listed name are still only an image response.
  await check('disguised', results, async () => {
    const response = await page.goto(`${BASE}/api/view/${ids.disguised}`);
    assert.equal(response.headers()['content-type'], 'image/png');
    assert.equal(response.headers()['x-content-type-options'], 'nosniff');
    assert.equal(await page.evaluate(() => document.contentType), 'image/png');
    assert.equal(await page.evaluate(() => window.__executed ?? null), null);
  });

  // Every error a member can see carries a request ID, whether or not they may open the file.
  await check('errors', results, async () => {
    const other = await browser.newContext();
    const stranger = await other.newPage();
    await signIn(stranger, process.env.PREVIEW_SECOND_KEY);
    const guest = await (await browser.newContext()).newPage();
    const seenErrors = [];
    for (const [who, client, id, status] of [
      ['other member', stranger, ids.image, 404], ['other member pdf', stranger, ids.pdf, 404],
      ['signed out', guest, ids.image, 401], ['missing', stranger, randomUUID(), 404]
    ]) {
      const response = await client.goto(`${BASE}/view/${id}`);
      assert.equal(response.status(), status, who);
      const requestId = response.headers()['x-request-id'];
      assert.match(requestId ?? '', /^[a-f\d-]{36}$/, who);
      assert.ok((await client.content()).includes(requestId), `${who}: the page does not show request ID ${requestId}`);
      assert.ok(!(await client.content()).includes(FILES.image[0]), `${who}: the page leaks the file name`);
      seenErrors.push(`${who} ${status} ${requestId}`);
      if (client === stranger && id === ids.image) await client.screenshot({ path: `${OUT}/${name}-error.png` });
    }
    const raw = await stranger.request.get(`${BASE}/api/view/${ids.image}`, { headers: { accept: 'application/json' } });
    assert.equal(raw.status(), 404);
    assert.equal((await raw.json()).requestId, raw.headers()['x-request-id']);
    await other.close();
    return { seenErrors };
  });

  await browser.close();
}

const launchers = {
  // The new headless mode is the one that ships Chromium's PDF viewer, as members' browsers do.
  chromium: () => chromium.launch({ channel: 'chromium', args: ['--autoplay-policy=no-user-gesture-required'] }),
  firefox: () => firefox.launch({
    // Playwright's Firefox turns pdf.js off, which leaves only the fallback text in the frame.
    firefoxUserPrefs: { 'media.autoplay.default': 0, 'media.autoplay.blocking_policy': 0, 'pdfjs.disabled': false }
  })
};
const shared = {};
for (const name of BROWSERS) {
  try {
    await proveBrowser(name, launchers[name], shared);
  } catch (error) {
    summary.browsers[name] ??= {};
    summary.browsers[name].fatal = String(error?.message ?? error);
    failures.push(`${name}: ${summary.browsers[name].fatal}`);
  }
}

await writeFile(`${OUT}/summary.json`, JSON.stringify(summary, null, 2));
for (const [name, results] of Object.entries(summary.browsers)) {
  for (const [key, result] of Object.entries(results)) {
    if (key === 'fatal') console.log(`${name} FATAL ${result}`);
    else console.log(`${name.padEnd(8)} ${key.padEnd(9)} ${result.ok ? 'PASS' : 'FAIL ' + result.error}`);
  }
}
if (failures.length) {
  console.error(`${failures.length} browser check(s) failed`);
  process.exit(1);
}
console.log('Browser view proof passed.');
