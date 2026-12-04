const owner = '4fb28b99-fb58-4396-8ca6-cc8450dee650';
const retention = 30 * 24 * 60 * 60 * 1000;

export async function proveLifecycle({ db, runtime, url, access, smoke }) {
  async function tick() {
    const response = await runtime.dispatchFetch(url.origin + '/__scheduled');
    if (response.status !== 204) throw new Error('Retention sweep failed: ' + await response.text());
  }
  await smoke('tests/lifecycle_smoke.py', 'prepare');
  await tick();
  const findTrashed = db.prepare("SELECT object_key FROM drive_entries WHERE account_id = ? AND name = 'Age out.txt'").bind(owner);
  const object = await findTrashed.first('object_key');
  if (!object) throw new Error('New Trash entry purged before retention deadline');
  await db.prepare("UPDATE drive_entries SET trashed_at = ? WHERE account_id = ? AND name = 'Age out.txt'")
    .bind(Date.now() - retention - 1, owner).run();
  await smoke('tests/lifecycle_smoke.py', 'aged');
  await tick();
  if (await findTrashed.first()) throw new Error('Expired Trash metadata still present');
  const mock = await runtime.getWorker('mock');
  async function checkRemoved(key) {
    const response = await mock.fetch('https://fixtures.invalid/drive-fixtures/lanes/drivetransfers/' + key,
      { method: 'HEAD', headers: { authorization: 'AWS4-HMAC-SHA256 Credential=' + access + '/fixture' } });
    if (response.status !== 404) throw new Error('Expired object still present');
  }
  await checkRemoved(object);
  await smoke('tests/lifecycle_smoke.py', 'close');
  const query = db.prepare('SELECT object_key FROM drive_entries WHERE account_id = ? AND object_key IS NOT NULL').bind(owner);
  const closing = (await query.all()).results;
  await tick();
  if ((await query.all()).results.length !== closing.length) throw new Error('Closure grace period was skipped');
  await db.prepare('UPDATE drive_closures SET delete_after = ? WHERE account_id = ?').bind(Date.now() - 1, owner).run();
  for (let i = 0; i < 3; i++) await tick();
  if (await db.prepare('SELECT id FROM drive_entries WHERE account_id = ?').bind(owner).first()) {
    throw new Error('Closed workspace metadata still present');
  }
  for (const { object_key } of closing) await checkRemoved(object_key);
  await smoke('tests/lifecycle_smoke.py', 'removed');
}
