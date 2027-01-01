// What a member sees when Drive cannot be reached halfway, in a real browser on a local Worker.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { localSite } from './fixtures/local-site.mjs';

const previewKey = crypto.randomUUID();
const site = await localSite(previewKey, { quota: true });
let browser;
try {
  const { origin } = await site.ready;
  const db = await site.getD1Database('DRIVE_LIBRARY', 'web');
  browser = await chromium.launch();

  async function open() {
    const context = await browser.newContext();
    await context.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    await page.goto(origin);
    await page.getByLabel('Preview key').fill(previewKey);
    await page.keyboard.press('Enter');
    await page.getByRole('heading', { name: 'My files', exact: true }).waitFor();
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
    await context.close();
  }

  // Issue #120: a failed folder load must not replace the page that holds the chosen file.
  for (const phase of ['sending', 'waiting to retry']) {
    const { context, page } = await open();
    const folderName = `Offline folder (${phase})`;
    await page.getByRole('button', { name: 'New folder' }).click();
    await page.getByLabel('Name', { exact: true }).fill(folderName);
    await page.getByRole('button', { name: 'Create folder' }).click();
    const folder = page.getByRole('link', { name: folderName, exact: true });
    await folder.waitFor();

    const size = 6 * 1024 * 1024;
    const name = `Offline upload (${phase}).txt`;
    const failPart = Promise.withResolvers();
    const partUrl = '**/api/upload/*/2';
    await page.route(partUrl, async (route) => {
      await failPart.promise;
      await route.abort();
    }, { times: 1 });
    const lastPart = page.waitForRequest(partUrl);
    await upload(page, name, size);
    await lastPart;

    await context.setOffline(true);
    await page.waitForFunction(() => !navigator.onLine);
    const retry = page.getByRole('button', { name: 'Retry upload' });
    if (phase === 'waiting to retry') {
      failPart.resolve();
      await retry.waitFor();
    } else {
      await page.getByRole('progressbar', { name: `Uploading ${name}` }).waitFor();
    }

    const notice = page.getByRole('status').filter({ hasText: 'Reconnect to open this folder.' });
    const outcome = Promise.race([
      notice.waitFor().then(() => 'stayed on My files'),
      page.waitForEvent('framenavigated', (frame) => frame === page.mainFrame()).then((frame) => `navigated to ${frame.url()}`)
    ]);
    try {
      const [result] = await Promise.all([outcome, folder.click()]);
      assert.equal(result, 'stayed on My files', `Offline folder click while ${phase}`);
      await page.getByRole('heading', { name: 'My files', exact: true }).waitFor();
    } finally {
      failPart.resolve();
    }
    await retry.waitFor();

    await context.setOffline(false);
    await notice.waitFor({ state: 'hidden' });
    await retry.click();
    await page.getByRole('status').filter({ hasText: `Uploaded ${name}.` }).waitFor();
    const { results } = await db.prepare('SELECT size, pending_size AS pending FROM drive_entries WHERE name = ?').bind(name).all();
    assert.deepEqual(results, [{ size, pending: null }]);
    await context.close();
  }
} finally {
  await browser?.close();
  await site.dispose();
}
console.log('An interrupted upload keeps its page and Retry finishes it. A lost reply keeps the page and shows what was saved. Leaving asks first.');
