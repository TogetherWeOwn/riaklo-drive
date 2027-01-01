import { AwsV4Signer } from 'aws4fetch';

const owner = '4fb28b99-fb58-4396-8ca6-cc8450dee650';
const retention = 30 * 24 * 60 * 60 * 1000;

export async function proveLifecycle({ db, runtime, url, access, storageSecret, smoke, secondKey }) {
  async function tick(suffix = '', expectedStatus = 204) {
    const response = await runtime.dispatchFetch(url.origin + '/__scheduled' + suffix);
    const body = await response.text();
    if (response.status !== expectedStatus) throw new Error('Unexpected sweep response: ' + response.status + ' ' + body);
    if (expectedStatus === 500 && !/^Retention sweep failed \([0-9a-f-]{36}\)$/.test(body)) {
      throw new Error('Sweep failure lacks a request ID');
    }
  }
  await smoke('tests/lifecycle_smoke.py', 'prepare');
  await tick();
  const findTrashed = db.prepare("SELECT object_key FROM drive_entries WHERE account_id = ? AND name = 'Age out.txt'").bind(owner);
  const object = await findTrashed.first('object_key');
  if (!object) throw new Error('New Trash entry purged before retention deadline');
  await db.prepare("UPDATE drive_entries SET trashed_at = ? WHERE account_id = ? AND name = 'Age out.txt'")
    .bind(Date.now() - retention - 1, owner).run();
  await smoke('tests/lifecycle_smoke.py', 'aged');
  await tick('?fixtureLifecycleOff=1');
  if (!await findTrashed.first()) throw new Error('Flag-off sweep deleted expired Trash');
  await tick('?fixtureStorageUnavailable=1', 500);
  if (!await findTrashed.first()) throw new Error('Sweep removed metadata despite storage failure');
  await tick();
  if (await findTrashed.first()) throw new Error('Expired Trash metadata still present');
  const mock = await runtime.getWorker('mock');
  async function checkRemoved(key) {
    const signed = await new AwsV4Signer({
      url: 'https://fixtures.invalid/drive-fixtures/lanes/drivetransfers/' + key,
      method: 'HEAD', headers: { 'cache-control': 'no-store' },
      accessKeyId: access, secretAccessKey: storageSecret, service: 's3', region: 'test', allHeaders: true
    }).sign();
    const response = await mock.fetch(signed.url, { method: signed.method, headers: signed.headers });
    if (response.status !== 404) throw new Error('Expired object still present');
  }
  await checkRemoved(object);
  await smoke('tests/lifecycle_smoke.py', 'aged');
  await smoke('tests/lifecycle_smoke.py', 'close');
  const query = db.prepare('SELECT object_key FROM drive_entries WHERE account_id = ? AND object_key IS NOT NULL').bind(owner);
  const closing = (await query.all()).results;
  const deadline = Date.now() + 120_000;
  await db.batch([
    db.prepare('UPDATE drive_closures SET delete_after = ? WHERE account_id = ?').bind(deadline, owner),
    db.prepare('UPDATE drive_entries SET trashed_at = ? WHERE account_id = ? AND trashed_at IS NOT NULL')
      .bind(deadline - retention - 86_400_000, owner)
  ]);
  await tick();
  if ((await query.all()).results.length !== closing.length) throw new Error('Closure grace period was skipped');
  await smoke('tests/lifecycle_smoke.py', 'grace');
  await db.prepare('UPDATE drive_closures SET delete_after = ? WHERE account_id = ?').bind(Date.now() - 1, owner).run();
  await smoke('tests/lifecycle_smoke.py', 'expired');
  for (let i = 0; i < 3; i++) await tick();
  if (await db.prepare('SELECT id FROM drive_entries WHERE account_id = ?').bind(owner).first()) {
    throw new Error('Closed workspace metadata still present');
  }
  if (await db.prepare('SELECT bytes FROM drive_usage WHERE account_id = ?').bind(owner).first()) {
    throw new Error('Closed workspace usage metadata still present');
  }
  for (const { object_key } of closing) await checkRemoved(object_key);
  await smoke('tests/lifecycle_smoke.py', 'removed');

  // A full batch of repeatedly failing deletes must not starve fresh expiry.
  const retryOwner = crypto.randomUUID();
  const freshOwner = crypto.randomUUID();
  const expiredAt = Date.now() - retention - 1;
  const file = db.prepare(`
    INSERT INTO drive_entries
      (account_id, id, name, kind, size, added_at, modified_at, object_key, trash_root, trashed_at, purge_attempt_at)
    VALUES (?1, ?2, ?2, 'file', 0, ?3, ?3, ?4, ?2, ?3, ?5)
  `);
  const folder = db.prepare(`
    INSERT INTO drive_entries
      (account_id, id, name, kind, size, added_at, modified_at, trash_root, trashed_at, purge_attempt_at)
    VALUES (?1, ?2, ?2, 'folder', 0, ?3, ?3, ?2, ?3, ?4)
  `);
  await db.batch([
    ...Array.from({ length: 10 }, () => file.bind(retryOwner, crypto.randomUUID(), expiredAt, crypto.randomUUID(), Date.now() - 1)),
    folder.bind(freshOwner, crypto.randomUUID(), expiredAt, null)
  ]);
  await tick('?fixtureStorageUnavailable=1', 500);
  const count = db.prepare('SELECT count(*) AS total FROM drive_entries WHERE account_id = ?');
  if (await count.bind(freshOwner).first('total') !== 0 || await count.bind(retryOwner).first('total') !== 10) {
    throw new Error('Failed storage deletes blocked fresh expiry or lost retained metadata');
  }

  const retryFolder = crypto.randomUUID();
  await db.batch([
    folder.bind(retryOwner, retryFolder, expiredAt, expiredAt),
    ...Array.from({ length: 10 }, () => folder.bind(freshOwner, crypto.randomUUID(), expiredAt, null))
  ]);
  await tick('?fixtureStorageUnavailable=1', 500);
  if (await count.bind(freshOwner).first('total') !== 0 || await count.bind(retryOwner).first('total') !== 10) {
    throw new Error('Failed storage deletes left other expired entries for a later sweep');
  }

  // Mail retries a save with the same operation after Mail stopped. It must not bring back a file the member moved to Trash.
  const mail = await runtime.getWorker('mail');
  const drive = async (method, ...args) => (await mail.fetch('https://mail.internal/', {
    method: 'POST', body: JSON.stringify({ method, args })
  })).json();
  const second = 'cf4ecb1b-6812-4244-a299-fcb65f6762db';
  const operation = crypto.randomUUID();
  const saved = await drive('save', second, operation, 'Minutes.md');
  if (!saved.ok) throw new Error('Mail save failed: ' + JSON.stringify(saved));
  const signIn = await fetch(new URL('/?/signIn', url), {
    method: 'POST', headers: { origin: url.origin }, body: new URLSearchParams({ previewKey: secondKey }), redirect: 'manual'
  });
  await fetch(new URL('/?/trash', url), {
    method: 'POST', redirect: 'manual', body: new URLSearchParams({ id: saved.value.id }),
    headers: { origin: url.origin, cookie: signIn.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ') }
  });
  const entries = db.prepare('SELECT id, size, trashed_at FROM drive_entries WHERE account_id = ? AND name LIKE ?').bind(second, 'Minutes%');
  const trashed = (await entries.all()).results;
  if (trashed.length !== 1 || !trashed[0].trashed_at) throw new Error('The saved file did not move to Trash');
  const retries = await Promise.all([drive('find', second, operation), drive('save', second, operation, 'Minutes.md'),
    drive('save', second, operation, 'Minutes.md')]);
  if (retries.some((result) => result.ok || result.problem !== 'missing') ||
      JSON.stringify((await entries.all()).results) !== JSON.stringify(trashed)) {
    throw new Error('A Mail retry brought back a file in Trash: ' + JSON.stringify(retries));
  }
}
