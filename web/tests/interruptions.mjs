// What a member sees when Drive cannot be reached halfway, in a real browser on a local Worker.
import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';
import { localSite } from './fixtures/local-site.mjs';

const previewKey = crypto.randomUUID();
const site = await localSite(previewKey, { quota: true });
let browser;
try {
  const { origin } = await site.ready;
  const db = await site.getD1Database('DRIVE_LIBRARY', 'web');
  browser = await chromium.launch();

  let storageState;
  async function open() {
    const context = await browser.newContext({ storageState });
    await context.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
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

  // A discard can succeed before a different file is selected, but reply after the connection drops.
  {
    const { context, page } = await open();
    const retry = page.getByRole('button', { name: 'Retry upload' });
    await context.route('**/api/upload/*/1', (route) => route.abort(), { times: 2 });
    await upload(page, 'Abandoned.txt', 10);
    await retry.waitFor();
    await page.reload({ waitUntil: 'networkidle' });
    const held = Promise.withResolvers();
    const release = Promise.withResolvers();
    await page.route('**/?/discard*', async (route) => {
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      held.resolve();
      await release.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    const old = page.getByRole('button', { name: 'Discard upload Abandoned.txt' });
    await old.click();
    await held.promise;
    const name = 'Keep selected.txt';
    await upload(page, name, 12);
    await retry.waitFor();
    await context.setOffline(true);
    await page.waitForFunction(() => !navigator.onLine);
    release.resolve();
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
  console.log('An interrupted upload keeps its page and Retry finishes it. A lost reply keeps the page and shows what was saved. Leaving asks first.');

  for (const phase of ['sending while online', 'waiting to retry while online', 'online event during an outage', 'going offline while sending']) {
    await test(`folder navigation preserves the selected file: ${phase}`, async () => {
      const { context, page } = await open();
      const sending = phase === 'sending while online' || phase === 'going offline while sending';
      const offlineEvent = phase === 'online event during an outage' || phase === 'going offline while sending';
      const part = Promise.withResolvers();
      const release = Promise.withResolvers();
      let unreachable = true;
      const size = 6 * 1024 * 1024;
      const name = `${phase}.txt`;
      try {
        await page.route('**/api/upload/*/2', async (route) => {
          part.resolve();
          if (sending) await release.promise;
          await route.abort();
        }, { times: 1 });
        await page.route((url) => url.origin === origin && ['/', '/__data.json', '/health'].includes(url.pathname), (route) => {
          // A HEAD request can succeed even when SvelteKit cannot load the folder data.
          if (!unreachable || (sending && route.request().method() === 'HEAD')) return route.continue();
          return route.abort();
        });
        await upload(page, name, size);
        await part.promise;
        const progress = page.getByRole('progressbar', { name: `Uploading ${name}` });
        const retry = page.getByRole('button', { name: 'Retry upload' });
        await (sending ? progress : retry).waitFor();
        if (offlineEvent) await context.setOffline(true);
        assert.equal(await page.evaluate(() => navigator.onLine), !offlineEvent);

        const startUrl = page.url();
        const heading = page.getByRole('heading', { name: 'My files', exact: true });
        const folder = page.getByRole('link', { name: 'Plans 2027', exact: true });
        const notice = page.getByText('Reconnect to open this folder.', { exact: true });
        const outcome = Promise.race([
          notice.waitFor().then(() => 'stayed on My files'),
          page.waitForEvent('framenavigated', (frame) => frame === page.mainFrame()).then(() => 'left My files')
        ]);
        await folder.click();
        assert.equal(await outcome, 'stayed on My files');
        assert.equal(page.url(), startUrl);
        assert.equal(await heading.isVisible(), true);
        assert.equal(await (sending ? progress : retry).isVisible(), true);

        if (offlineEvent) {
          const historyLength = await page.evaluate(() => history.length);
          await page.getByRole('link', { name: 'My files', exact: true }).first().click();
          await page.waitForLoadState('networkidle');
          assert.equal(await page.evaluate(() => history.length), historyLength);
          assert.equal(await notice.isVisible(), true);
          const failedProbe = page.waitForEvent('requestfailed', (request) => new URL(request.url()).pathname === '/__data.json');
          await context.setOffline(false);
          await failedProbe;
          assert.equal(await notice.isVisible(), true, 'an online event must keep the notice while Drive is unreachable');
          await context.setOffline(true);
          unreachable = false;
          await context.setOffline(false);
          await notice.waitFor({ state: 'hidden' });
          assert.equal(page.url(), startUrl, 'reconnecting does not open the folder automatically');
        } else {
          unreachable = false;
          // A newer choice of My files must win over the delayed folder response.
          const delayed = Promise.withResolvers();
          const request = page.waitForRequest('**/__data.json*');
          await page.route('**/__data.json*', async (route) => {
            await delayed.promise;
            await route.continue();
          }, { times: 1 });
          await folder.click();
          const lookup = await request;
          const home = page.getByRole('link', { name: 'My files', exact: true }).first();
          await home.click();
          await home.click();
          const finished = page.waitForEvent('requestfinished', (request) => request === lookup);
          delayed.resolve();
          await finished;
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          assert.equal(page.url(), startUrl);
          assert.equal(await heading.isVisible(), true);
          assert.equal(await (sending ? progress : retry).isVisible(), true);
        }

        await folder.click();
        const folderHeading = page.getByRole('heading', { name: 'Plans 2027', exact: true });
        await folderHeading.waitFor();
        await notice.waitFor({ state: 'hidden' });
        if (sending) {
          await page.goBack();
          await heading.waitFor();
          await page.goForward();
          await folderHeading.waitFor();
          assert.equal(await progress.isVisible(), true);
        }
        release.resolve();
        await retry.click();
        await page.getByRole('status').filter({ hasText: `Uploaded ${name}.` }).waitFor();
        const { results } = await db.prepare('SELECT size, pending_size AS pending FROM drive_entries WHERE name = ?').bind(name).all();
        assert.deepEqual(results, [{ size, pending: null }]);
      } finally {
        release.resolve();
        await context.close();
      }
    });
  }

  for (const { destination, direction } of [
    { destination: 'folder', direction: 'link' },
    { destination: 'Trash', direction: 'link' },
    { destination: 'folder', direction: 'Back' },
    { destination: 'folder', direction: 'Forward' },
    { destination: 'Trash', direction: 'Back' },
    { destination: 'Trash', direction: 'Forward' }
  ]) {
    const trash = destination === 'Trash';
    await test(`Retry survives a file selected after ${destination} ${direction} starts`, async () => {
      const { context, page } = await open();
      const release = Promise.withResolvers();
      const name = `Late selection ${destination} ${direction}.txt`;
      const size = 6 * 1024 * 1024;
      try {
        const root = page.url();
        const link = page.getByRole('link', { name: trash ? 'Trash and export' : 'Plans 2027', exact: true });
        if (direction !== 'link') {
          await link.click();
          await page.getByRole('heading', { name: trash ? 'Trash' : 'Plans 2027', exact: true }).waitFor();
          if (direction === 'Back') await page.getByRole('link', { name: 'My files', exact: true }).first().click();
          else await page.goBack();
          await page.waitForURL(root);
          await page.getByRole('heading', { name: 'My files', exact: true }).waitFor();
        }

        const dataRoute = trash ? '**/data/__data.json*' : '**/__data.json*';
        const started = page.waitForRequest(dataRoute);
        await page.route(dataRoute, async (route) => {
          await release.promise;
          await route.abort();
        }, { times: 1 });
        const part = '**/api/upload/*/2';
        await page.route(part, (route) => route.abort());
        if (direction === 'link') await link.click();
        else await page.evaluate((delta) => history.go(delta), direction === 'Back' ? -1 : 1);
        await started;
        await upload(page, name, size);
        const retry = page.getByRole('button', { name: 'Retry upload' });
        await retry.waitFor();
        release.resolve();
        await page.getByText(trash ? 'Reconnect to leave My files.' : 'Reconnect to open this folder.').waitFor();
        await page.waitForURL(root);
        assert.equal(await retry.isEnabled(), true);
        await page.unroute(part);
        await retry.click();
        await page.getByRole('status').filter({ hasText: `Uploaded ${name}.` }).waitFor();
        const { results } = await db.prepare('SELECT size, pending_size FROM drive_entries WHERE name = ?').bind(name).all();
        assert.deepEqual(results, [{ size, pending_size: null }]);
      } finally {
        release.resolve();
        await context.close();
      }
    });
  }

  for (const action of ['Back', 'Forward', 'Redirect', 'Early redirect', 'Delayed Back', 'Delayed Forward']) {
    const redirect = action.toLowerCase().includes('redirect');
    const back = action.endsWith('Back');
    await test(`retry survives ${action} during folder navigation`, async () => {
      const { context, page } = await open();
      const link = (name) => page.getByRole('link', { name, exact: true });
      const heading = (name) => page.getByRole('heading', { name, exact: true }).waitFor();
      const name = `Interrupted ${action}.txt`;
      try {
        if (!redirect) {
          await link('Trash and export').click();
          await heading('Trash');
          if (back) await link('My files').click();
          else await page.goBack();
          await heading('My files');
        }
        const root = page.url();
        // Removing the last page route can release a held folder response in Playwright.
        const firstPart = '**/api/upload/*/1';
        await page.route(firstPart, (route) => route.abort());
        const release = Promise.withResolvers();
        if (redirect) {
          await page.route('**/__data.json*', async (route) => {
            await release.promise;
            await route.fulfill({ json: { type: 'redirect', status: 303, location: '/data' } });
          }, { times: 1 });
          if (action === 'Early redirect') {
            const started = page.waitForRequest('**/__data.json*');
            await link('Plans 2027').click();
            await started;
          }
        }
        await upload(page, name, 12);
        const retry = page.getByRole('button', { name: 'Retry upload' });
        await retry.waitFor();
        if (redirect) {
          if (action === 'Redirect') await link('Plans 2027').click();
          release.resolve();
          await page.getByText('Could not open this folder.', { exact: false }).waitFor();
          assert.equal(await page.getByText('Reconnect to open this folder.').count(), 0);
        } else {
          const delayed = action.startsWith('Delayed');
          if (delayed) {
            const started = page.waitForRequest('**/data/__data.json*');
            await page.route('**/data/__data.json*', async (route) => {
              await release.promise;
              await route.abort();
            }, { times: 1 });
            await page.evaluate((delta) => history.go(delta), back ? -1 : 1);
            await started;
          }
          await context.setOffline(true);
          await page.waitForFunction(() => !navigator.onLine);
          if (delayed) release.resolve();
          else await page.evaluate((delta) => history.go(delta), back ? -1 : 1);
          await page.getByText('Reconnect to leave My files.').waitFor();
          await page.waitForURL(root);
          await context.setOffline(false);
        }
        assert.equal(page.url(), root);
        assert.equal(await retry.isEnabled(), true);
        if (redirect) {
          await link('Plans 2027').click();
          await heading('Plans 2027');
        }
        await page.unroute(firstPart);
        await retry.click();
        await page.getByRole('status').filter({ hasText: `Uploaded ${name}.` }).waitFor();
        if (!redirect) {
          if (back) await page.goBack();
          else await page.goForward();
          await heading('Trash');
        }
      } finally {
        await context.close();
      }
    });
  }
} finally {
  await browser?.close();
  await site.dispose();
}
