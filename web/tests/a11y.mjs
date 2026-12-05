import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import axe from 'axe-core';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { chromium } from 'playwright';
import { unstable_splitSqlQuery } from 'wrangler';

async function localSite(previewKey) {
  const bundle = resolve('.svelte-kit/test-site');
  const modulesRoot = resolve(bundle, 'test-worker');
  const files = await readdir(modulesRoot);
  const compatibilityDate = '2026-12-04';
  const worker = new Miniflare(convertV4MiniflareOptions({
    host: '127.0.0.1',
    workers: [
      {
        name: 'web',
        modulesRoot,
        modules: [
          { type: 'ESModule', path: resolve(modulesRoot, 'worker.js') },
          ...files.filter((name) => name.endsWith('.html')).map((name) => ({
            type: 'Text', path: resolve(modulesRoot, name)
          }))
        ],
        compatibilityDate,
        assets: {
          directory: resolve(bundle, 'cloudflare'),
          binding: 'ASSETS',
          routerConfig: { has_user_worker: true },
          run_worker_first: ['/*', '!/_app/*']
        },
        bindings: {
          APP_NAME: 'Files fixture',
          CF_WEB_ANALYTICS_TOKEN: '00000000000000000000000000000000',
          PREVIEW_HOST: '127.0.0.1',
          PREVIEW_KEY: previewKey,
          PREVIEW_SECOND_KEY: crypto.randomUUID(),
          PREVIEW_MODE: 'library',
          DRIVE_LIFECYCLE_ENABLED: 'true',
          DRIVE_EXPORT_KEY: crypto.randomUUID() + crypto.randomUUID()
        },
        serviceBindings: { DRIVE_STORAGE: 'storage' },
        d1Databases: ['DRIVE_LIBRARY'],
        ratelimits: { SIGNIN_RATE_LIMIT: { namespace_id: '21203', simple: { limit: 20, period: 60 } } },
        durableObjects: {
          PREVIEW_WORKSPACES: { className: 'PreviewWorkspace', useSQLite: true },
          DRIVE_UPLOADS: { className: 'TransferUpload', useSQLite: true }
        }
      },
      { name: 'storage', compatibilityDate, modules: true, scriptPath: 'tests/fixtures/a11y-storage.mjs' }
    ]
  }));
  try {
    const db = await worker.getD1Database('DRIVE_LIBRARY', 'web');
    for (const migration of (await readdir('migrations')).filter((name) => name.endsWith('.sql')).sort()) {
      const statements = unstable_splitSqlQuery(await readFile(`migrations/${migration}`, 'utf8'));
      await db.batch(statements.map((statement) => db.prepare(statement)));
    }
    return worker;
  } catch (error) {
    await worker.dispose();
    throw error;
  }
}

async function routePage(page, url) {
  const response = await page.goto(url);
  assert.equal(response.status(), 200, new URL(url).pathname);
  if (process.env.A11Y_SHA) assert.equal(response.headers()['x-app-revision'], process.env.A11Y_SHA);
}

async function tabTo(page, control) {
  for (let count = 0; count < 30; count++) {
    await page.keyboard.press('Tab');
    if (await control.evaluate((element) => document.activeElement === element)) {
      assert.equal(await control.evaluate((element) => getComputedStyle(element).outlineStyle), 'solid');
      return;
    }
  }
  assert.fail('Tab did not reach ' + control);
}

const hosted = process.env.A11Y_URL && new URL(process.env.A11Y_URL);
if (hosted) {
  assert.match(hosted.origin, /^https:\/\/ts-riaklo-[a-z0-9]+-web\.[a-z0-9-]+\.workers\.dev$/);
  assert.ok(process.env.A11Y_PREVIEW_KEY, 'A workers.dev check requires a synthetic workspace key');
}
const previewKey = process.env.A11Y_PREVIEW_KEY ?? crypto.randomUUID();
const worker = hosted ? undefined : await localSite(previewKey);
const problems = [];
let browser;
try {
  const origin = hosted?.origin ?? (await worker.ready).origin;
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 320, height: 800 }, reducedMotion: 'reduce' });
  await context.route('https://static.cloudflareinsights.com/**', (route) => route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);

  async function audit(state) {
    await page.evaluate(axe.source);
    const violations = await page.evaluate(async () => (await window.axe.run({
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] }
    })).violations.map(({ id, nodes }) => ({ id, targets: nodes.map(({ target }) => target) })));
    const width = page.viewportSize().width;
    const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    if (scrollWidth > width) problems.push(`${state} at ${width}px: page overflows to ${scrollWidth}px`);
    if (violations.length) problems.push(`${state} at ${width}px: ${JSON.stringify(violations)}`);
  }

  await routePage(page, origin);
  assert.equal(await page.locator('#svelte-announcer').evaluate((element) => getComputedStyle(element).position), 'absolute');
  await audit('Preview sign-in');
  const key = page.getByLabel('Preview key');
  await tabTo(page, key);
  await page.keyboard.insertText('incorrect-preview-key');
  await page.keyboard.press('Enter');
  const signInError = page.getByText('Sign-in could not finish.', { exact: false });
  await signInError.waitFor();
  assert.match(await signInError.textContent(), /Request ID [a-f0-9-]{36}/);
  await page.getByRole('button', { name: 'Retry sign-in' }).waitFor();
  await key.fill('');
  await page.keyboard.insertText(previewKey);
  await page.keyboard.press('Enter');
  await page.getByRole('heading', { name: 'My files', exact: true }).waitFor();
  await page.getByRole('heading', { name: 'No files yet' }).waitFor();

  await audit('File library');
  await page.reload();
  await page.keyboard.press('Tab');
  const skip = page.getByRole('link', { name: 'Skip to files' });
  if (!(await skip.count()) || !(await skip.evaluate((link) => document.activeElement === link))) {
    problems.push('File library: the first Tab does not focus the skip link');
  } else {
    await page.keyboard.press('Enter');
    assert.equal(await page.getByRole('main').evaluate((main) => document.activeElement === main), true);
  }
  const folder = page.getByRole('button', { name: 'New folder' });
  await tabTo(page, folder);
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'New folder' });
  await dialog.waitFor();
  assert.equal(await dialog.getByLabel('Name').evaluate((input) => document.activeElement === input), true);
  await audit('New folder dialog');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await folder.evaluate((button) => document.activeElement === button), true);

  const upload = page.getByRole('button', { name: 'Upload file' });
  const failedCommands = new Map([['start', crypto.randomUUID()], ['complete', crypto.randomUUID()]]);
  const requestIds = new Map(failedCommands);
  let quotaFull = true;
  await page.route('**/api/upload', async (route) => {
    const { operation } = route.request().postDataJSON();
    if (operation === 'start' && quotaFull) {
      quotaFull = false;
      await route.fulfill({ status: 409, json: { problem: 'quota', requestId: crypto.randomUUID() } });
      return;
    }
    const requestId = failedCommands.get(operation);
    if (!requestId) {
      await route.continue();
      return;
    }
    failedCommands.delete(operation);
    await route.fulfill({ status: 503, headers: { 'x-request-id': requestId },
      json: { message: 'Test failure.' } });
  });
  let firstPart = true;
  const secondPart = Promise.withResolvers();
  await page.route('**/api/upload/*/*', async (route) => {
    if (firstPart) {
      firstPart = false;
      await route.abort();
      return;
    }
    if (route.request().url().endsWith('/2')) await secondPart.promise;
    await route.continue();
  });
  const filename = 'Synthetic-' + 'longfilename'.repeat(7) + '.txt';
  async function pickFile() {
    const chooser = page.waitForEvent('filechooser');
    await tabTo(page, upload);
    await page.keyboard.press('Enter');
    await (await chooser).setFiles({
      name: filename, mimeType: 'text/plain', buffer: Buffer.alloc(6 * 1024 * 1024, 97)
    });
  }
  await pickFile();
  await page.getByRole('alert').filter({ hasText: 'Select Upload file to choose a file that fits.' }).waitFor();
  assert.equal(await upload.isEnabled(), true);
  await pickFile();
  const retry = page.getByRole('button', { name: 'Retry upload' });
  const startError = page.getByRole('alert').filter({ hasText: 'Could not start the upload.' });
  await startError.waitFor();
  assert.ok((await startError.textContent()).includes(requestIds.get('start')));
  await tabTo(page, retry);
  await page.keyboard.press('Enter');
  const error = page.getByRole('alert').filter({ hasText: 'Could not send file data' });
  await error.waitFor();
  assert.match(await error.textContent(), /Client request ID [a-f0-9-]{36}/);
  assert.match(await error.textContent(), /Select Retry upload to continue/);
  await audit('Upload error');
  await tabTo(page, retry);
  await page.keyboard.press('Enter');
  try {
    await page.getByRole('progressbar', { name: 'Uploading ' + filename }).waitFor();
    const progress = page.getByRole('status').filter({ hasText: '% uploaded' });
    await progress.waitFor({ state: 'attached' });
    await audit('Upload progress');
  } finally {
    secondPart.resolve();
  }
  const finishError = page.getByRole('alert').filter({ hasText: 'Could not finish saving the file.' });
  await finishError.waitFor();
  assert.ok((await finishError.textContent()).includes(requestIds.get('complete')));
  await retry.click();
  await page.getByRole('status').filter({ hasText: 'Uploaded ' + filename }).waitFor();
  await audit('Populated library');
  const row = page.getByRole('row').filter({ hasText: filename });
  if (await row.evaluate((element) => element.scrollWidth > element.getBoundingClientRect().width + 1)) {
    problems.push('Populated library: file row requires horizontal scrolling at 320px');
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  await audit('Populated library');
  await page.setViewportSize({ width: 320, height: 800 });

  const trashFile = row.getByRole('button', { name: 'Move to Trash: ' + filename, exact: true });
  await tabTo(page, trashFile);
  await page.keyboard.press('Enter');
  await page.getByRole('status').filter({ hasText: 'Moved to Trash' }).waitFor();
  const trash = page.getByRole('link', { name: 'Trash and export', exact: true });
  if (!(await trash.isVisible())) {
    problems.push('File library: Trash and export is hidden at 320px');
    await routePage(page, origin + '/data');
  } else {
    await tabTo(page, trash);
    await page.keyboard.press('Enter');
  }
  await page.getByRole('heading', { name: 'Trash and export' }).waitFor();
  await audit('Trash and export');
  const manifest = page.getByRole('link', { name: 'Download export manifest' });
  const download = page.waitForEvent('download');
  await tabTo(page, manifest);
  await page.keyboard.press('Enter');
  const file = await download;
  assert.match(file.suggestedFilename(), /\.json$/);
  assert.match(await readFile(await file.path(), 'utf8'), /Synthetic-longfilename/);

  const restore = page.getByRole('button', { name: 'Restore ' + filename });
  await tabTo(page, restore);
  await page.keyboard.press('Enter');
  await page.getByText('Trash is empty.').waitFor();
  assert.match(await page.getByRole('status').filter({ hasText: 'Item restored' }).textContent(), /Item restored/);
  assert.equal(await page.getByRole('heading', { name: 'Trash', exact: true })
    .evaluate((heading) => document.activeElement === heading), true);

  await routePage(page, origin);
  await trashFile.click();
  await page.getByRole('status').filter({ hasText: 'Moved to Trash' }).waitFor();
  const nativeContext = await browser.newContext({ javaScriptEnabled: false, storageState: await context.storageState() });
  const nativePage = await nativeContext.newPage();
  await routePage(nativePage, origin + '/data');
  await nativePage.getByRole('button', { name: 'Restore ' + filename }).press('Enter');
  await nativePage.getByText('Trash is empty.').waitFor();
  await nativeContext.close();
  await routePage(page, origin + '/support/export');
  await audit('Export help');
} finally {
  await browser?.close();
  await worker?.dispose();
}
assert.deepEqual(problems, []);
console.log('Drive axe and keyboard checks passed for preview sign-in, library, dialog, upload progress and error, Trash, and export.');
