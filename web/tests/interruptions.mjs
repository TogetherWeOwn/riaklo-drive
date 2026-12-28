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
    await context.route('https://static.cloudflareinsights.com/**', (route) => route.abort());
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
    const end = await begin(session);
    const name = `Lost ${outage}.txt`;
    await upload(page, name, 6 * 1024 * 1024);
    await page.getByRole('alert').filter({ hasText: 'Select Retry upload to continue.' }).waitFor();
    await page.waitForLoadState('networkidle');
    await end();
    await page.getByRole('button', { name: 'Retry upload' }).click();
    await page.getByRole('status').filter({ hasText: `Uploaded ${name}.` }).waitFor();
    const { results } = await db.prepare('SELECT size, pending_size AS pending FROM drive_entries WHERE name = ?').bind(name).all();
    assert.deepEqual(results, [{ size: 6 * 1024 * 1024, pending: null }]);
    await context.close();
  }
} finally {
  await browser?.close();
  await site.dispose();
}
console.log('An upload that loses the connection or the database keeps its page, and Retry finishes it.');
