import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { chromium, request } from 'playwright';
import { measureMobileVitals, testOrigin } from 'suite-web-shell/test/mobile-vitals';
import { localSite } from './fixtures/local-site.mjs';

const { MOBILE_DRIVE_URL, MOBILE_PREVIEW_KEY, MOBILE_SHA, MOBILE_SAMPLES, MOBILE_REPORT } = process.env;
if (MOBILE_DRIVE_URL) {
  assert.match(MOBILE_SHA ?? '', /^[a-f0-9]{40}$/);
  assert.ok(MOBILE_PREVIEW_KEY, 'A workers.dev check requires a synthetic workspace key');
}
const previewKey = MOBILE_DRIVE_URL ? MOBILE_PREVIEW_KEY : crypto.randomUUID();
const revision = MOBILE_SHA ?? 'mobile-fixture';
const worker = MOBILE_DRIVE_URL ? undefined : await localSite(previewKey, { seedLibrary: true, revision });

try {
  const origin = testOrigin(MOBILE_DRIVE_URL ?? (await worker.ready).origin);
  const appName = MOBILE_DRIVE_URL
    ? (await readFile('wrangler.toml', 'utf8')).match(/^APP_NAME = "([^"]+)"$/m)[1]
    : 'Files fixture';
  const client = await request.newContext({ extraHTTPHeaders: { origin, accept: 'text/html' } });
  let storageState;
  try {
    const signIn = await client.post(origin + '/?/signIn', { form: { previewKey }, maxRedirects: 0 });
    assert.equal(signIn.status(), 303, 'Synthetic workspace sign-in');
    storageState = await client.storageState();
  } finally {
    await client.dispose();
  }

  const libraryScenarios = [
    ['/ (library)', '/', 'My files'],
    ['/?folder=… (50 files)', '/?folder=00000000-0000-4000-8000-000000000001', 'Fixture files']
  ].map(([name, path, heading]) => ({
    name, url: origin + path, heading, storageState,
    async interact(page) {
      // The announcer is inserted by SvelteKit once the app can handle input.
      await page.locator('#svelte-announcer').waitFor({ state: 'attached' });
      await page.getByRole('button', { name: 'New folder' }).tap();
      await page.getByRole('dialog', { name: 'New folder' }).waitFor();
    }
  }));
  const report = await measureMobileVitals({
    chromium,
    instrumentation: new URL('web-vitals.iife.js', import.meta.resolve('web-vitals')),
    samples: Number(MOBILE_SAMPLES ?? '5'),
    revision,
    scenarios: [
      {
        name: '/ (sign-in)', url: origin, heading: appName,
        async interact(page) {
          await page.getByLabel('Preview key').tap();
          assert.equal(await page.locator(':focus').getAttribute('id'), 'preview-key');
        }
      },
      ...libraryScenarios,
      {
        name: '/support', url: origin + '/support', heading: 'Help and FAQs',
        async interact(page) {
          await page.keyboard.press('Tab');
          assert.equal(await page.locator('a:focus').count(), 1);
        }
      }
    ]
  });
  assert.ok(report.every(({ visits }) => visits.every(({ blockingCss }) => blockingCss === 0)),
    'First render requires a stylesheet fetch');
  assert.ok(report.filter(({ route }) => route === '/support').every(({ visits }) => visits.every(({ js }) => js === 0)),
    'Help requires hydration');
  if (MOBILE_REPORT) await writeFile(MOBILE_REPORT, JSON.stringify(report, null, 2) + '\n');
} finally {
  await worker?.dispose();
}
