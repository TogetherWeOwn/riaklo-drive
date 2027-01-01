// What a member sees when Drive cannot be reached halfway, in a real browser on a local Worker.
import assert from 'node:assert/strict';
import { chromium, firefox } from 'playwright';
import { localSite } from './fixtures/local-site.mjs';

const previewKey = crypto.randomUUID();
const site = await localSite(previewKey, { quota: true });
let browser;
try {
  const { origin } = await site.ready;
  const db = await site.getD1Database('DRIVE_LIBRARY', 'web');
  browser = await (process.argv.includes('--firefox') ? firefox : chromium).launch();

  // The cases share one synthetic library. Sign in once, then isolate each browser context.
  let storageState;
  async function open(withoutNavigation = false) {
    const context = await browser.newContext({ storageState });
    await context.route('https://static.cloudflareinsights.com/**', (route) => route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    if (withoutNavigation) await page.addInitScript(() => Object.defineProperty(window, 'navigation', { value: undefined }));
    await page.goto(origin);
    if (!storageState) {
      await page.getByLabel('Preview key').fill(previewKey);
      await page.keyboard.press('Enter');
    }
    await page.getByRole('heading', { name: 'My files', exact: true }).waitFor();
    storageState ??= await context.storageState();
    await page.reload({ waitUntil: 'networkidle' });
    return { context, page };
  }

  async function upload(page, name, size) {
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Upload file' }).click();
    await (await chooser).setFiles({ name, mimeType: 'text/plain', buffer: Buffer.alloc(size, 97) });
  }

  const outages = {
    async connection({ context, page }) {
      await page.route('**/api/upload/*/2', async (route) => {
        await context.setOffline(true);
        await route.abort();
      }, { times: 1 });
      return () => context.setOffline(false);
    },
    // Issue #118: the connection dropped while the page refreshed itself during an upload.
    async refresh({ context, page }) {
      const drop = async (route) => {
        await context.setOffline(true);
        await route.abort();
      };
      await page.route('**/__data.json*', drop);
      await page.route('**/api/upload/*/2', drop);
      return async () => {
        await page.unrouteAll({ behavior: 'wait' });
        await context.setOffline(false);
      };
    },
    async database({ page }) {
      await page.route('**/api/upload/*/2', async (route) => {
        await db.prepare('ALTER TABLE drive_entries RENAME TO drive_entries_away').run();
        await route.continue();
      }, { times: 1 });
      return () => db.prepare('ALTER TABLE drive_entries_away RENAME TO drive_entries').run();
    }
  };
  for (const [outage, begin] of Object.entries(outages)) {
    const session = await open();
    const { context, page } = session;
    const available = page.locator('[data-storage-remaining]');
    const before = Number(await available.getAttribute('data-storage-remaining'));
    const end = await begin(session);
    const name = `Lost ${outage}.txt`;
    await upload(page, name, 6 * 1024 * 1024);
    await page.getByRole('alert').filter({ hasText: 'Select Retry upload to continue.' }).waitFor();
    await page.waitForLoadState('networkidle');
    assert.equal(Number(await available.getAttribute('data-storage-remaining')), before - 6 * 1024 * 1024);
    await end();
    await page.getByRole('button', { name: 'Retry upload' }).click();
    await page.getByRole('status').filter({ hasText: `Uploaded ${name}.` }).waitFor();
    const { results } = await db.prepare('SELECT size, pending_size AS pending FROM drive_entries WHERE name = ?').bind(name).all();
    assert.deepEqual(results, [{ size: 6 * 1024 * 1024, pending: null }]);
    await context.close();
  }

  // A rename refreshes the page while the reply that starts an upload is on its way. The later figure must win in both orders.
  for (const order of ['reservation first', 'refresh first']) {
    const { context, page } = await open();
    const available = page.locator('[data-storage-remaining]');
    const remaining = async () => Number(await available.getAttribute('data-storage-remaining'));
    const folder = `Order ${order}`;
    await page.getByRole('button', { name: 'New folder' }).click();
    await page.getByLabel('Name', { exact: true }).fill(folder);
    await page.getByRole('button', { name: 'Create folder' }).click();
    await page.getByRole('link', { name: folder, exact: true }).waitFor();
    const before = await remaining();
    const size = 6 * 1024 * 1024;
    let taken = size;

    const waiting = Promise.withResolvers();
    const release = Promise.withResolvers();
    await page.route('**/api/upload', async (route) => {
      const response = order === 'reservation first' ? await route.fetch() : undefined;
      waiting.resolve();
      await release.promise;
      await (response ? route.fulfill({ response }) : route.continue());
    }, { times: 1 });
    const lastPart = Promise.withResolvers();
    const lastPartSent = Promise.withResolvers();
    await page.route('**/api/upload/*/2', async (route) => {
      lastPartSent.resolve();
      await lastPart.promise;
      await route.continue();
    });
    await upload(page, `${order}.txt`, size);
    await waiting.promise;

    if (order === 'reservation first') {
      const other = await open();
      await upload(other.page, 'Other tab.txt', 1024);
      await other.page.getByRole('status').filter({ hasText: 'Uploaded Other tab.txt.' }).waitFor();
      await other.context.close();
      taken += 1024;
    }
    await page.getByRole('button', { name: `Rename ${folder}` }).click();
    await page.getByLabel('Name', { exact: true }).fill(`${folder} renamed`);
    await page.getByRole('button', { name: 'Save name' }).click();
    await page.getByRole('link', { name: `${folder} renamed`, exact: true }).waitFor();
    assert.equal(await remaining(), order === 'reservation first' ? before - taken : before, `${order}: after the refresh`);

    release.resolve();
    await lastPartSent.promise;
    assert.equal(await remaining(), before - taken, `${order}: after the start reply`);
    lastPart.resolve();
    await page.getByRole('status').filter({ hasText: `Uploaded ${order}.txt.` }).waitFor();
    assert.equal(await remaining(), before - taken, `${order}: after the upload`);
    await context.close();
  }

  // A change is saved and its reply is lost. The page, the upload on it and a true list of files must stay.
  {
    const { context, page } = await open();
    const loseReply = (action) => page.route(`**/*${action}*`, async (route) => {
      await route.fetch();
      await route.abort();
    }, { times: 1 });
    const notice = page.getByRole('alert').filter({ hasText: /did not confirm this change.*Client request ID [a-f0-9-]{36}/s });
    await page.getByRole('button', { name: 'New folder' }).click();
    await page.getByLabel('Name', { exact: true }).fill('Plans');
    await page.getByRole('button', { name: 'Create folder' }).click();
    await page.getByRole('link', { name: 'Plans', exact: true }).waitFor();
    const lastPart = Promise.withResolvers();
    await page.route('**/api/upload/*/2', async (route) => {
      await lastPart.promise;
      await route.continue();
    });
    await upload(page, 'Running.txt', 6 * 1024 * 1024);
    const progress = page.getByRole('progressbar', { name: 'Uploading Running.txt' });
    await progress.waitFor();

    await loseReply('rename');
    await page.getByRole('button', { name: 'Rename Plans' }).click();
    await page.getByLabel('Name', { exact: true }).fill('Plans 2027');
    await page.getByRole('button', { name: 'Save name' }).click();
    await notice.waitFor();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await page.getByRole('link', { name: 'Plans 2027', exact: true }).waitFor();

    await loseReply('trash');
    await page.getByRole('button', { name: 'Move to Trash: Plans 2027' }).click();
    await notice.waitFor();
    await page.getByRole('link', { name: 'Plans 2027', exact: true }).waitFor({ state: 'detached' });

    // Without a connection there is nothing to refresh, and the page still stays.
    await context.setOffline(true);
    await page.getByRole('button', { name: 'Move to Trash: Lost connection.txt' }).click();
    await notice.waitFor();
    await context.setOffline(false);
    assert.equal(await progress.isVisible(), true);
    lastPart.resolve();
    await page.getByRole('status').filter({ hasText: 'Uploaded Running.txt.' }).waitFor();

    await page.getByRole('button', { name: 'New folder' }).click();
    await page.getByLabel('Name', { exact: true }).fill('After a lost reply');
    await page.getByRole('button', { name: 'Create folder' }).click();
    await page.getByRole('link', { name: 'After a lost reply', exact: true }).waitFor();
    await page.getByText('Folder created.', { exact: true }).waitFor();
    await notice.waitFor({ state: 'hidden' });

    await page.getByRole('link', { name: 'Trash and export' }).click();
    await loseReply('restore');
    await page.getByRole('button', { name: 'Restore Plans 2027' }).click();
    await notice.waitFor();
    await page.getByText('Trash is empty.').waitFor();
    await context.close();
  }

  // The upload finished but its reply was lost, so a discard comes too late. The member must see that the file is saved.
  {
    const { context, page } = await open();
    let lost = false;
    await page.route('**/api/upload', async (route) => {
      if (lost || route.request().postDataJSON().operation !== 'complete') return route.continue();
      lost = true;
      await route.fetch();
      await route.abort();
    });
    await upload(page, 'Too late.txt', 10);
    await page.getByRole('button', { name: 'Discard upload' }).click();
    await page.getByRole('alert').filter({ hasText: 'It already finished or was removed. Check your files.' }).waitFor();
    await page.getByRole('button', { name: 'Move to Trash: Too late.txt' }).waitFor();
    await context.close();
  }

  // An offline folder click must leave the file selected so the upload can be retried.
  {
    const { context, page } = await open();
    const part = Promise.withResolvers();
    const release = Promise.withResolvers();
    await page.route('**/api/upload/*/2', async (route) => {
      part.resolve();
      await release.promise;
      await route.abort();
    }, { times: 1 });
    const name = 'Offline folder.txt';
    const size = 6 * 1024 * 1024;
    await upload(page, name, size);
    await part.promise;
    await context.setOffline(true);
    await page.getByRole('link', { name: 'Plans 2027', exact: true }).click();
    await page.getByText('Reconnect to open this folder.').waitFor();
    assert.equal(new URL(page.url()).searchParams.has('folder'), false);
    release.resolve();
    await page.getByRole('alert').filter({ hasText: 'Select Retry upload to continue.' }).waitFor();
    await context.setOffline(false);
    await page.getByRole('button', { name: 'Retry upload' }).click();
    await page.getByRole('status').filter({ hasText: `Uploaded ${name}.` }).waitFor();
    await page.getByRole('link', { name: `Download ${name}` }).waitFor();
    const stored = await db.prepare('SELECT size FROM drive_entries WHERE name = ? AND pending_size IS NULL')
      .bind(name).first('size');
    assert.equal(stored, size);
    await context.close();
  }

  // Back must preserve a retry even when there is no folder request in flight.
  {
    const { context, page, link, opened, interrupt, finish, retry } = await retryPage('Offline Back at rest.txt');
    await link('Plans 2027').click();
    await opened('Plans 2027');
    await page.getByRole('navigation', { name: 'Folder path' }).getByRole('link', { name: 'My files' }).click();
    await opened('My files');
    const root = page.url();
    await interrupt();
    await context.setOffline(true);
    await page.goBack();
    await page.getByText('Reconnect to open this folder.').waitFor();
    await page.waitForURL(root);
    assert.equal(await retry.isEnabled(), true);

    await context.setOffline(false);
    await page.goBack();
    await opened('Plans 2027');
    await page.goForward();
    await opened('My files');
    await finish();
    await context.close();
  }

  async function holdReply(page, pattern) {
    const waiting = Promise.withResolvers();
    const release = Promise.withResolvers();
    await page.route(pattern, async (route) => {
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      waiting.resolve();
      if (await release.promise === 'drop') return route.abort();
      await route.fulfill({ response });
    }, { times: 1 });
    return { waiting: waiting.promise, release: release.resolve, drop: () => release.resolve('drop') };
  }

  // A discard can succeed before a different file is selected, but reply after the connection drops.
  {
    const { context, page } = await open();
    const retry = page.getByRole('button', { name: 'Retry upload' });
    await context.route('**/api/upload/*/1', (route) => route.abort(), { times: 2 });
    await upload(page, 'Abandoned.txt', 10);
    await retry.waitFor();
    await page.reload({ waitUntil: 'networkidle' });
    const discard = await holdReply(page, '**/?/discard*');
    const old = page.getByRole('button', { name: 'Discard upload Abandoned.txt' });
    await old.click();
    await discard.waiting;
    const name = 'Keep selected.txt';
    await upload(page, name, 12);
    await retry.waitFor();
    await context.setOffline(true);
    discard.release();
    await page.getByText('Upload discarded.', { exact: true }).waitFor();
    await old.waitFor({ state: 'detached' });
    assert.equal(await retry.isEnabled(), true);
    await context.setOffline(false);
    await retry.press('Enter');
    await page.getByRole('status').filter({ hasText: `Uploaded ${name}.` }).waitFor();
    await page.getByRole('link', { name: `Download ${name}` }).waitFor();
    await old.waitFor({ state: 'detached' });
    await context.close();
  }

  // SvelteKit skips beforeNavigate for a second link while the first folder is still loading.
  {
    const { context, page } = await open();
    const name = 'Overlapping folders.txt';
    await page.route('**/api/upload/*/1', (route) => route.abort(), { times: 1 });
    await upload(page, name, 12);
    const retry = page.getByRole('button', { name: 'Retry upload' });
    await retry.waitFor();
    const first = await holdReply(page, '**/__data.json*');
    await page.getByRole('link', { name: 'Plans 2027', exact: true }).click();
    await first.waiting;
    await context.setOffline(true);
    const second = page.getByRole('link', { name: 'After a lost reply', exact: true });
    await second.press('Enter');
    await page.getByText('Reconnect to open this folder.').waitFor();
    await second.click();
    first.release();
    await page.getByRole('heading', { name: 'Plans 2027', exact: true }).waitFor();
    assert.equal(await retry.isEnabled(), true);
    await context.setOffline(false);
    await retry.press('Enter');
    await page.getByRole('status').filter({ hasText: `Uploaded ${name}.` }).waitFor();
    await page.getByRole('navigation', { name: 'Folder path' }).getByRole('link', { name: 'My files' }).click();
    await page.getByRole('link', { name: `Download ${name}` }).waitFor();
    await context.close();
  }

  async function pauseSecondPart(page, name) {
    const part = Promise.withResolvers();
    const release = Promise.withResolvers();
    const parts = [];
    await page.route('**/api/upload/*/*', async (route) => {
      parts.push(route.request().url().split('/').at(-1));
      if (parts.length !== 2) return route.continue();
      part.resolve();
      await release.promise;
      await route.abort();
    });
    const size = 6 * 1024 * 1024;
    await upload(page, name, size);
    await part.promise;
    const progress = page.getByRole('progressbar', { name: `Uploading ${name}` });
    assert.equal(await progress.evaluate((bar) => bar.value), 5 * 1024 * 1024);
    return { release, progress, parts, size };
  }

  // Back and Forward also skip beforeNavigate while a folder response is outstanding.
  for (const direction of ['Back', 'Forward']) {
    const { context, page } = await open();
    const asked = [];
    page.on('dialog', async (dialog) => {
      asked.push(dialog.type());
      await dialog.dismiss();
    });
    const link = (name) => page.getByRole('link', { name, exact: true });
    const opened = (name) => page.getByRole('heading', { name, exact: true }).waitFor();
    if (direction === 'Back') {
      for (const name of ['Alpha', 'Beta']) {
        await page.getByRole('button', { name: 'New folder' }).click();
        await page.getByLabel('Name', { exact: true }).fill(name);
        await page.getByRole('button', { name: 'Create folder' }).click();
        await link(name).waitFor();
      }
    }
    await link('Beta').click();
    await opened('Beta');
    if (direction === 'Back') {
      await page.getByRole('navigation', { name: 'Folder path' }).getByRole('link', { name: 'My files' }).click();
    } else {
      await page.goBack();
    }
    await opened('My files');
    const root = page.url();
    const entry = () => page.evaluate(() => navigation.currentEntry.key);
    const original = await entry();
    const name = `Offline ${direction}.txt`;
    const { release, progress, parts, size } = await pauseSecondPart(page, name);
    const alpha = await holdReply(page, '**/__data.json*');
    await link('Alpha').click();
    await alpha.waiting;
    await context.setOffline(true);
    const notice = page.getByText('Reconnect to open this folder.');
    if (direction === 'Forward') {
      await page.goForward();
      await notice.waitFor();
      await page.waitForURL(root);
      assert.equal(await progress.isVisible(), true);
    }
    release.resolve();
    const retry = page.getByRole('button', { name: 'Retry upload' });
    await retry.waitFor();
    await link('Beta').press('Enter');
    await notice.waitFor();
    for (let i = 0; i < 2; i++) {
      if (direction === 'Back') await page.goBack();
      else await page.goForward();
      await page.waitForURL(root);
      assert.equal(await entry(), original);
      assert.equal(await retry.isEnabled(), true);
    }

    if (direction === 'Back') {
      alpha.release();
      await opened('Alpha');
      await context.setOffline(false);
    } else {
      await context.setOffline(false);
      await notice.waitFor({ state: 'hidden' });
      await page.goForward();
      await opened('Beta');
      alpha.release();
    }
    await retry.press('Enter');
    await page.getByRole('status').filter({ hasText: `Uploaded ${name}.` }).waitFor();
    assert.deepEqual(parts, ['1', '2', '2']);
    const { results } = await db.prepare('SELECT size, pending_size FROM drive_entries WHERE name = ?').bind(name).all();
    assert.deepEqual(results, [{ size, pending_size: null }]);
    await page.goBack();
    await opened('My files');
    assert.equal(await entry(), original);
    await link(`Download ${name}`).waitFor();
    await page.goForward();
    await opened(direction === 'Back' ? 'Alpha' : 'Beta');
    assert.deepEqual(asked, []);
    await context.close();
  }

  // Unlike a delayed success, a dropped Alpha reply must leave the original page intact.
  for (const action of ['Beta', 'Back']) {
    const { context, page } = await open();
    const asked = [];
    page.on('dialog', async (dialog) => {
      asked.push(dialog.type());
      await dialog.dismiss();
    });
    const link = (name) => page.getByRole('link', { name, exact: true });
    const opened = (name) => page.getByRole('heading', { name, exact: true }).waitFor();
    await link('Beta').click();
    await opened('Beta');
    await page.getByRole('navigation', { name: 'Folder path' }).getByRole('link', { name: 'My files' }).click();
    await opened('My files');
    const root = page.url();
    const original = await page.evaluate(() => navigation.currentEntry.key);
    const name = `Dropped Alpha after ${action}.txt`;
    const { release, parts, size } = await pauseSecondPart(page, name);
    const alpha = await holdReply(page, '**/__data.json*');
    await link('Alpha').click();
    await alpha.waiting;
    await context.setOffline(true);
    if (action === 'Back') await page.goBack();
    else await link('Beta').click();
    await page.getByText('Reconnect to open this folder.').waitFor();
    await page.waitForURL(root);
    release.resolve();
    const retry = page.getByRole('button', { name: 'Retry upload' });
    await retry.waitFor();
    assert.equal(await retry.isEnabled(), true);
    const dropped = page.waitForEvent('requestfailed', (request) => new URL(request.url()).pathname === '/__data.json');
    alpha.drop();
    await dropped;
    await page.getByRole('alert').filter({ hasText: 'Could not open this folder.' }).waitFor();
    assert.equal(page.url(), root);
    assert.equal(await page.evaluate(() => navigation.currentEntry.key), original);
    assert.equal(await retry.isEnabled(), true);
    await context.setOffline(false);
    await retry.click();
    await page.getByRole('status').filter({ hasText: `Uploaded ${name}.` }).waitFor();
    await link(`Download ${name}`).waitFor();
    assert.deepEqual(parts, ['1', '2', '2']);
    const { results } = await db.prepare('SELECT size, pending_size FROM drive_entries WHERE name = ?').bind(name).all();
    assert.deepEqual(results, [{ size, pending_size: null }]);
    await link('Alpha').click();
    await opened('Alpha');
    await page.goBack();
    await opened('My files');
    assert.deepEqual(asked, []);
    await context.close();
  }

  // Another page would not show that the upload failed, so the member is asked before leaving. Downloads and folders do not ask.
  {
    const { context, page } = await open();
    const asked = [];
    page.on('dialog', async (dialog) => {
      asked.push(dialog.type());
      await dialog.dismiss();
    });
    const question = () => page.waitForEvent('dialog').catch(() => assert.fail('Leaving during an upload did not ask'));
    const download = async () => {
      const saved = page.waitForEvent('download');
      await page.getByRole('link', { name: 'Download Running.txt' }).click();
      await saved;
    };
    await context.route('**/api/download/*', (route) => route.fulfill({
      headers: { 'content-disposition': 'attachment; filename="Running.txt"' }, body: 'a'
    }));
    // The router must still ask after a download.
    await download();
    const lastPart = Promise.withResolvers();
    await page.route('**/api/upload/*/2', async (route) => {
      await lastPart.promise;
      await route.abort();
    });
    await upload(page, 'Left behind.txt', 6 * 1024 * 1024);
    const progress = page.getByRole('progressbar', { name: 'Uploading Left behind.txt' });
    await progress.waitFor();
    const trash = page.getByRole('link', { name: 'Trash and export' });
    await Promise.all([question(), trash.click()]);
    await download();
    await page.getByRole('link', { name: 'Plans 2027', exact: true }).click();
    await page.getByRole('heading', { name: 'Plans 2027', exact: true }).waitFor();
    assert.deepEqual(asked, ['confirm']);
    await Promise.all([question(), page.evaluate(() => location.reload())]);
    assert.deepEqual(asked, ['confirm', 'beforeunload']);
    assert.equal(await progress.isVisible(), true);

    lastPart.resolve();
    await page.getByRole('alert').filter({ hasText: 'Select Retry upload to continue.' }).waitFor();
    await trash.click();
    await page.getByRole('heading', { name: 'Trash', exact: true }).waitFor();
    assert.equal(asked.length, 2);

    // The failed attempt belonged to the old page. With a listing supplied by the
    // local fixture, offline history must work again after that page unmounts.
    if (browser.browserType() === firefox) {
      // Firefox rejects offline requests before Playwright can route them. Cache
      // the same local Worker response before disconnecting, for this URL only.
      const listing = await page.request.get(origin + '/__data.json?x-sveltekit-trailing-slash=1&x-sveltekit-invalidated=01');
      assert.equal(listing.status(), 200);
      await page.evaluate(({ url, body }) => {
        const fetch = window.fetch;
        window.fetch = (input, init) => String(input) === url && !navigator.onLine
          ? Promise.resolve(new Response(body, { headers: { 'content-type': 'application/json' } }))
          : fetch(input, init);
      }, { url: listing.url(), body: await listing.text() });
    } else {
      await page.route('**/__data.json*', async (route) => route.fulfill({ response: await route.fetch() }));
    }
    await context.setOffline(true);
    assert.equal(await page.evaluate(() => navigator.onLine), false);
    await page.evaluate(() => history.go(-2));
    await page.getByRole('heading', { name: 'My files', exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Retry upload' }).count(), 0);
    await context.close();
  }

  async function retryPage(name, withoutNavigation = false) {
    const { context, page } = await open(withoutNavigation);
    const link = (name) => page.getByRole('link', { name, exact: true });
    const opened = (name) => page.getByRole('heading', { name, exact: true }).waitFor();
    const retry = page.getByRole('button', { name: 'Retry upload' });
    // Removing the last route can release a held folder response in Playwright.
    const part = '**/api/upload/*/1';
    await page.route(part, (route) => route.abort());
    async function interrupt() {
      await upload(page, name, 12);
      await retry.waitFor();
    }
    async function finish() {
      await page.unroute(part);
      assert.equal(await retry.isEnabled(), true);
      await retry.click();
      await page.getByRole('status').filter({ hasText: `Uploaded ${name}.` }).waitFor();
      await link(`Download ${name}`).waitFor();
    }
    return { context, page, link, opened, interrupt, finish, retry };
  }

  // Back can leave My files, or skip beforeNavigate during a router load begun before selection.
  for (const outside of [true, false]) {
    const { context, page, link, opened, interrupt, finish, retry } =
      await retryPage(outside ? 'Back to Trash.txt' : 'Without Navigation API.txt', !outside);
    const root = page.url();
    if (outside) {
      await link('Trash and export').click();
      await opened('Trash');
      await link('My files').click();
      await opened('My files');
      await interrupt();
    } else {
      assert.equal(await page.evaluate(() => typeof window.navigation), 'undefined');
      await link('Beta').click();
      await opened('Beta');
      await page.getByRole('navigation', { name: 'Folder path' }).getByRole('link', { name: 'My files' }).click();
      await opened('My files');
    }
    const alpha = await holdReply(page, '**/__data.json*');
    await link('Alpha').click();
    await alpha.waiting;
    if (!outside) await interrupt();
    assert.equal(page.url(), root);
    await context.setOffline(true);
    await page.goBack();
    await page.getByText('Reconnect to open this folder.').waitFor();
    await page.waitForURL(root);
    assert.equal(await retry.isEnabled(), true);
    await context.setOffline(false);
    if (outside) {
      page.once('dialog', (dialog) => dialog.dismiss());
      await Promise.all([page.waitForEvent('dialog'), page.goBack()]);
      await page.waitForURL(root);
      assert.equal(await retry.isEnabled(), true);
    }
    alpha.release();
    await opened('Alpha');
    await page.goBack();
    await opened('My files');
    await finish();
    if (outside) {
      // A member who accepts leaving can still return and resume the reserved upload.
      await page.route('**/api/upload/*/1', (route) => route.abort(), { times: 1 });
      await upload(page, 'Leave by choice.txt', 12);
      await retry.waitFor();
      page.once('dialog', (dialog) => dialog.accept());
      await Promise.all([page.waitForEvent('dialog'), page.goBack()]);
    } else {
      await page.goBack();
    }
    await opened(outside ? 'Trash' : 'Beta');
    await page.goForward();
    await opened('My files');
    if (outside) await page.getByRole('button', { name: 'Resume upload Leave by choice.txt' }).waitFor();
    await context.close();
  }

  // A same-page history change does not run beforeNavigate. The late reply must not erase Forward.
  {
    const { context, page, link, interrupt, finish } = await retryPage('Shallow history.txt');
    const root = page.url();
    await link('Skip to files').press('Enter');
    await page.waitForURL(root + '#workspace-files');
    await interrupt();
    const alpha = await holdReply(page, '**/__data.json*');
    await link('Alpha').click();
    await alpha.waiting;
    await page.goBack();
    await page.waitForURL(root);
    const finished = page.waitForEvent('requestfinished', (request) => new URL(request.url()).pathname === '/__data.json');
    alpha.release();
    await finished;
    await page.waitForLoadState('networkidle');
    assert.equal(page.url(), root);
    await page.goForward();
    await page.waitForURL(root + '#workspace-files');
    await finish();
    await context.close();
  }

  for (const direction of ['Back', 'Forward']) {
    const { context, page, link, opened, interrupt, finish, retry } =
      await retryPage(`Offline ${direction} to Trash.txt`, direction === 'Back');
    await link('Trash and export').click();
    await opened('Trash');
    if (direction === 'Back') await link('My files').click();
    else await page.goBack();
    await opened('My files');
    const root = page.url();
    await interrupt();
    await context.setOffline(true);
    await page.evaluate((direction) => history.go(direction === 'Back' ? -1 : 1), direction);
    await page.getByText('Reconnect to open this folder.').waitFor();
    await page.waitForURL(root);
    assert.equal(await retry.isEnabled(), true);
    await context.setOffline(false);
    await finish();
    if (direction === 'Back') await page.goBack();
    else await page.goForward();
    await opened('Trash');
    await context.close();
  }

  for (const action of ['Back', 'Forward', 'Redirect']) {
    const { context, page, link, opened, interrupt, finish, retry } = await retryPage('Interrupted ' + action + '.txt');
    await link('Beta').click();
    await opened('Beta');
    if (action === 'Forward') await page.goBack();
    else await page.getByRole('navigation', { name: 'Folder path' }).getByRole('link', { name: 'My files' }).click();
    await opened('My files');
    const root = page.url();
    await interrupt();
    const waiting = page.waitForRequest('**/__data.json*');
    const release = Promise.withResolvers();
    await page.route('**/__data.json*', async (route) => {
      await release.promise;
      if (action === 'Redirect') return route.fulfill({ json: { type: 'redirect', status: 303, location: '/data' } });
      await route.abort();
    }, { times: 1 });
    await page.evaluate((delta) => history.go(delta), action === 'Forward' ? 1 : -1);
    await waiting;
    await context.setOffline(true);
    release.resolve();
    await page.getByRole('alert').filter({ hasText: 'Could not open this folder.' }).waitFor();
    assert.equal(page.url(), root);
    assert.equal(await retry.isEnabled(), true);
    await context.setOffline(false);
    await finish();
    await context.close();
  }

  // The folder lookup begins before selection and redirects after the upload is interrupted.
  {
    const { context, page, link, interrupt, finish, retry } = await retryPage('Late redirect.txt');
    const root = page.url();
    const waiting = Promise.withResolvers();
    const release = Promise.withResolvers();
    await page.route('**/__data.json*', async (route) => {
      waiting.resolve();
      await release.promise;
      await route.fulfill({ json: { type: 'redirect', status: 303, location: '/data' } });
    }, { times: 1 });
    await link('Alpha').click();
    await waiting.promise;
    await interrupt();
    await context.setOffline(true);
    release.resolve();
    await page.getByRole('alert').filter({ hasText: 'Could not open this folder.' }).waitFor();
    assert.equal(page.url(), root);
    assert.equal(await retry.isEnabled(), true);
    await context.setOffline(false);
    await finish();
    await context.close();
  }

  // The folder was saved before disconnection. Its listing must refresh before the upload retries.
  {
    const { context, page, link, opened, interrupt, finish, retry } = await retryPage('Reconnected.txt');
    await interrupt();
    const saved = await holdReply(page, '**/?/folder*');
    await page.getByRole('button', { name: 'New folder' }).click();
    await page.getByLabel('Name', { exact: true }).fill('Created before disconnect');
    await page.getByRole('button', { name: 'Create folder' }).click();
    await saved.waiting;
    await context.setOffline(true);
    saved.release();
    await page.getByText('Folder created.', { exact: true }).waitFor();
    // The first online event need not mean the listing is reachable yet.
    const dropped = page.waitForEvent('requestfailed', (request) => new URL(request.url()).pathname === '/__data.json');
    await page.route('**/__data.json*', (route) => route.abort(), { times: 1 });
    await context.setOffline(false);
    await dropped;
    assert.equal(await retry.isEnabled(), true);
    await context.setOffline(true);
    await context.setOffline(false);
    await link('Created before disconnect').waitFor();

    // A redirect is not a listing. A different, successful folder load must still work.
    const root = page.url();
    await page.route('**/__data.json*', (route) => route.fulfill({
      json: { type: 'redirect', status: 303, location: '/data' }
    }), { times: 1 });
    await link('Alpha').click();
    await page.getByRole('alert').filter({ hasText: 'Could not open this folder.' }).waitFor();
    assert.equal(page.url(), root);
    await link('Beta').click();
    await opened('Beta');
    await page.goBack();
    await opened('My files');
    await finish();
    await context.close();
  }
} finally {
  await browser?.close();
  await site.dispose();
}
console.log('An interrupted upload keeps its page and Retry finishes it. A lost reply keeps the page and shows what was saved. Leaving asks first.');
