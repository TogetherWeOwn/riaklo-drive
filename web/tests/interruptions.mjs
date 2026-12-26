// Run against a local quota-enabled Worker with synthetic members only:
// TRANSFER_TEST_URL=http://127.0.0.1:8787 PREVIEW_KEY=... node tests/interruptions.mjs
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const origin = process.env.TRANSFER_TEST_URL;
assert.match(origin ?? '', /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/);
assert.ok(process.env.PREVIEW_KEY, 'A synthetic member preview key is required');
const browser = await chromium.launch();
try {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(origin);
  await page.locator('#preview-key').fill(process.env.PREVIEW_KEY);
  await page.locator('#preview-key').press('Enter');
  await page.getByRole('button', { name: 'Sign out' }).waitFor();
  const available = page.locator('[data-storage-remaining]');
  await available.waitFor();
  const before = Number(await available.getAttribute('data-storage-remaining'));
  const payload = Buffer.alloc(6 * 1024 * 1024 + 17, 0x61);
  assert.ok(before >= payload.length, 'Fixture workspace needs enough available quota');
  let drop = true;
  let refreshes = 0;
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname.endsWith('/__data.json') && drop) {
      refreshes++;
      return route.abort('internetdisconnected');
    }
    if (/^\/api\/upload\/[^/]+\/\d+$/.test(url.pathname) && drop) {
      return route.abort('internetdisconnected');
    }
    return route.continue();
  });
  await page.locator('input[type=file]').setInputFiles({ name: 'Synthetic interruption.bin', mimeType: 'application/octet-stream', buffer: payload });
  await page.getByRole('button', { name: 'Retry upload', exact: true }).waitFor();
  assert.equal(await available.getAttribute('data-storage-remaining'), String(before - payload.length));
  assert.equal(refreshes, 0, 'Upload start and failure must not invalidate the page');
  assert.equal(await page.getByRole('region', { name: 'File upload' }).getByText('Synthetic interruption.bin', { exact: true }).count(), 1);
  drop = false;
  await page.getByRole('button', { name: 'Retry upload', exact: true }).click();
  await page.getByText('Uploaded Synthetic interruption.bin.', { exact: true }).waitFor();
  const row = page.getByRole('row').filter({ hasText: 'Synthetic interruption.bin' });
  await row.waitFor();
  const download = await context.request.get(new URL(await row.getByRole('link', { name: 'Download Synthetic interruption.bin', exact: true }).getAttribute('href'), origin).href);
  assert.equal(download.status(), 200);
  assert.deepEqual(await download.body(), payload);
} finally {
  await browser.close();
}
