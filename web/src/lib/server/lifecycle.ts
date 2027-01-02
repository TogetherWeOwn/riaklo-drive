import { ok, problem, type FolderId, type Result } from '../drive.ts';
import { Signals } from './signals.ts';
import type { Storage } from './storage';
import type { TransferUpload } from './transfer-upload';

export const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const PAGE_SIZE = 50;
const PURGE_LIMIT = 10;
// Entries must go on the day they are due, so an hourly sweep keeps claiming batches.
// Both limits stay well inside what one scheduled run may call and how long it may take.
const PURGE_BATCHES = 50;
const PURGE_TIME_MS = 5 * 60 * 1000;

export function trashCutoff(now: number, deleteAfter?: number) {
  // Closing preserves the Trash that was still eligible for recovery at close.
  return Math.min(now, deleteAfter === undefined ? now : deleteAfter - RETENTION_MS) - RETENTION_MS;
}

type ManifestEntry = {
  id: string;
  parent: FolderId;
  name: string;
  kind: 'file' | 'folder';
  size: number;
  modifiedAt: number;
  trashedAt: number | null;
  objectKey: string | null;
};

export class Lifecycle {
  private readonly db: D1Database;
  private readonly accountId: string;
  private readonly signals: Signals;

  constructor(db: D1Database, accountId: string, signals = new Signals()) {
    this.db = db;
    this.accountId = accountId;
    this.signals = signals;
  }

  async state() {
    const { results, meta } = await this.db.prepare('SELECT delete_after AS deleteAfter FROM drive_closures WHERE account_id = ?')
      .bind(this.accountId).all<{ deleteAfter: number }>();
    this.signals.d1(meta);
    return results[0] ?? null;
  }

  async close() {
    const { meta } = await this.db.prepare('INSERT OR IGNORE INTO drive_closures VALUES (?, ?)')
      .bind(this.accountId, Date.now() + RETENTION_MS).run();
    this.signals.d1(meta);
  }

  async recordCoreClosure(deleteAfter: number) {
    const { meta } = await this.db.prepare(`
      INSERT INTO drive_closures (account_id, delete_after) VALUES (?, ?)
      ON CONFLICT(account_id) DO UPDATE SET delete_after = excluded.delete_after
      WHERE excluded.delete_after < drive_closures.delete_after
    `).bind(this.accountId, deleteAfter).run();
    this.signals.d1(meta);
  }

  async trash(id: string): Promise<Result<null>> {
    const result = await this.db.prepare(`
      WITH RECURSIVE items(id, pending_size) AS (
        SELECT id, pending_size FROM drive_entries WHERE account_id = ?1 AND id = ?2 AND trash_root IS NULL
        UNION ALL
        SELECT e.id, e.pending_size FROM drive_entries e JOIN items i ON e.parent_id = i.id
        WHERE e.account_id = ?1 AND e.trash_root IS NULL
      )
      UPDATE drive_entries SET trash_root = ?2, trashed_at = ?3
      WHERE account_id = ?1 AND id IN (SELECT id FROM items)
        AND NOT EXISTS (SELECT 1 FROM items WHERE pending_size IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM drive_closures WHERE account_id = ?1)
    `).bind(this.accountId, id, Date.now()).run();
    this.signals.d1(result.meta);
    if (result.meta.changes) return ok(null);
    if (await this.state()) return problem('accountClosed');
    const { results, meta } = await this.db.prepare('SELECT trash_root FROM drive_entries WHERE account_id = ? AND id = ?')
      .bind(this.accountId, id).all<{ trash_root: string | null }>();
    this.signals.d1(meta);
    return results[0]?.trash_root === null ? problem('pendingInTrash') : problem('missing');
  }

  async trashed(after: string, cutoff: number) {
    const { results, meta } = await this.db.prepare(`
      SELECT id, name, kind, trashed_at AS trashedAt FROM drive_entries
      WHERE account_id = ? AND id > ? AND trash_root = id AND trashed_at > ? AND purge_attempt_at IS NULL
      ORDER BY id LIMIT ?
    `).bind(this.accountId, after, cutoff, PAGE_SIZE + 1)
      .all<Pick<ManifestEntry, 'id' | 'name' | 'kind'> & { trashedAt: number }>();
    this.signals.d1(meta);
    const entries = results.slice(0, PAGE_SIZE);
    return { entries, next: results.length > PAGE_SIZE ? entries.at(-1)?.id : null };
  }

  async restore(id: string): Promise<Result<null>> {
    try {
      const updated = await this.db.prepare(`
        WITH root AS MATERIALIZED (
          SELECT id, parent_id FROM drive_entries
          WHERE account_id = ?1 AND id = ?2 AND trash_root = id AND trashed_at > ?3
        )
        UPDATE drive_entries AS e SET trash_root = NULL, trashed_at = NULL,
          parent_id = CASE WHEN e.id = ?2 AND NOT EXISTS (
            SELECT 1 FROM drive_entries p WHERE p.account_id = ?1 AND p.id = (SELECT parent_id FROM root)
              AND p.trash_root IS NULL
          ) THEN NULL ELSE e.parent_id END
        WHERE account_id = ?1 AND trash_root = (SELECT id FROM root)
          AND NOT EXISTS (SELECT 1 FROM drive_entries p
            WHERE p.account_id = ?1 AND p.trash_root = ?2 AND p.purge_attempt_at IS NOT NULL)
          AND NOT EXISTS (SELECT 1 FROM drive_closures WHERE account_id = ?1)
      `).bind(this.accountId, id, Date.now() - RETENTION_MS).run();
      this.signals.d1(updated.meta);
      if (updated.meta.changes) return ok(null);
    } catch (error) {
      if (error instanceof Error && error.message.includes('drive_sibling_name')) return problem('duplicate');
      throw error;
    }
    return problem(await this.state() ? 'accountClosed' : 'missing');
  }

  async manifest(after: string, cutoff: number) {
    const { results, meta } = await this.db.prepare(`
      SELECT id, parent_id AS parent, name, kind, size, modified_at AS modifiedAt,
        trashed_at AS trashedAt, object_key AS objectKey
      FROM drive_entries
      WHERE account_id = ? AND id > ? AND pending_size IS NULL AND purge_attempt_at IS NULL
        AND (kind = 'folder' OR object_key IS NOT NULL)
        AND (trashed_at IS NULL OR trashed_at > ?)
      ORDER BY id LIMIT ?
    `).bind(this.accountId, after, cutoff, PAGE_SIZE + 1).all<ManifestEntry>();
    this.signals.d1(meta);
    const entries = results.slice(0, PAGE_SIZE);
    return { entries, next: results.length > PAGE_SIZE ? entries.at(-1)?.id : null };
  }

  async exportFile(id: string, now: number) {
    const { results, meta } = await this.db.prepare(`
      SELECT e.name, e.size, e.object_key AS objectKey FROM drive_entries e
      LEFT JOIN drive_closures c ON c.account_id = e.account_id
      WHERE e.account_id = ?1 AND e.id = ?2 AND e.object_key IS NOT NULL AND e.pending_size IS NULL
        AND e.purge_attempt_at IS NULL AND (c.delete_after IS NULL OR c.delete_after > ?3)
        AND (e.trashed_at IS NULL OR e.trashed_at > coalesce(c.delete_after - ?4, ?3) - ?4)
    `).bind(this.accountId, id, now, RETENTION_MS).all<{ name: string; size: number; objectKey: string }>();
    this.signals.d1(meta);
    return results[0] ?? null;
  }
}

export async function purgeExpired(
  db: D1Database, storage: Storage, uploads: DurableObjectNamespace<TransferUpload>, now: number, signals = new Signals()
) {
  const started = Date.now();
  let processed = 0;
  let failures = 0;
  for (let batch = 0; batch < PURGE_BATCHES && Date.now() - started < PURGE_TIME_MS; batch++) {
    const purged = await purgeBatch(db, storage, uploads, now, signals);
    processed += purged.processed;
    failures += purged.failures;
    // Nothing is left to claim, or storage refused the whole batch.
    if (purged.failures === purged.processed) break;
  }
  // Empty workspaces can still have a usage row, including after a pending upload is discarded.
  const usage = await db.prepare(`
    DELETE FROM drive_usage WHERE account_id IN (
      SELECT c.account_id FROM drive_closures c JOIN drive_usage u ON u.account_id = c.account_id
      WHERE c.delete_after <= ?1
        AND NOT EXISTS (SELECT 1 FROM drive_entries e WHERE e.account_id = c.account_id)
      ORDER BY c.delete_after, c.account_id LIMIT ?2
    )
  `).bind(now, PURGE_LIMIT).run();
  signals.d1(usage.meta);
  return { processed, failures, usageRowsRemoved: usage.meta.changes };
}

async function purgeBatch(
  db: D1Database, storage: Storage, uploads: DurableObjectNamespace<TransferUpload>, now: number, signals: Signals
) {
  // Select whole-account expiry by the persisted closure, never by caller-supplied entry IDs.
  // Already-claimed entries stay claimed and can be retried by a later sweep after any interruption.
  // Alternate fresh work and retries so either group can make progress under load.
  const { results, meta } = await db.prepare(`
    WITH eligible AS (
      SELECT e.account_id, e.id, e.purge_attempt_at FROM drive_entries e
        WHERE e.purge_attempt_at < ?1
          AND NOT EXISTS (SELECT 1 FROM drive_preservation_holds h WHERE h.account_id = e.account_id AND h.file_id = e.id)
      UNION ALL
      SELECT e.account_id, e.id, NULL FROM drive_closures c
        JOIN drive_entries e ON e.account_id = c.account_id
        WHERE c.delete_after <= ?1 AND e.purge_attempt_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM drive_preservation_holds h WHERE h.account_id = e.account_id AND h.file_id = e.id)
      UNION ALL
      SELECT e.account_id, e.id, NULL FROM drive_entries e
        LEFT JOIN drive_closures c ON c.account_id = e.account_id
        WHERE e.trashed_at <= ?2 AND e.purge_attempt_at IS NULL
          AND (c.delete_after IS NULL OR (c.delete_after > ?1 AND e.trashed_at <= c.delete_after - ?4))
          AND NOT EXISTS (SELECT 1 FROM drive_preservation_holds h WHERE h.account_id = e.account_id AND h.file_id = e.id)
    ), candidates AS MATERIALIZED (
      SELECT e.account_id, e.id FROM eligible e
      WHERE NOT EXISTS (SELECT 1 FROM drive_entries child WHERE child.account_id = e.account_id
        AND child.parent_id = e.id)
      ORDER BY row_number() OVER (
        PARTITION BY e.purge_attempt_at IS NULL
        ORDER BY e.purge_attempt_at, e.account_id, e.id
      ), e.purge_attempt_at IS NOT NULL LIMIT ?3
    )
    UPDATE drive_entries SET purge_attempt_at = ?1
    WHERE (account_id, id) IN (SELECT account_id, id FROM candidates)
    RETURNING account_id AS accountId, id, object_key AS objectKey, pending_size AS pendingSize
  `).bind(now, now - RETENTION_MS, PURGE_LIMIT, 2 * RETENTION_MS)
    .all<{ accountId: string; id: string; objectKey: string | null; pendingSize: number | null }>();

  signals.d1(meta);
  let failures = 0;
  for (const { accountId, id, objectKey, pendingSize } of results) {
    try {
      if (pendingSize !== null) {
        // Serialize storage cleanup with any already-running multipart operation.
        const result = await uploads.getByName(JSON.stringify([accountId, id])).abort({ accountId, id }, 'expired');
        if (!result.ok && result.problem !== 'missing') throw new Error('Pending upload cleanup failed');
        continue;
      }
      const claimed = `account_id = ?1 AND id = ?2 AND object_key IS ?3
        AND pending_size IS NULL AND purge_attempt_at IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM drive_preservation_holds h WHERE h.account_id = ?1 AND h.file_id = ?2)`;
      const remove = `DELETE FROM drive_entries WHERE ${claimed}`;
      // Release a shared reference atomically. Keep the last reference claimed
      // until S3 deletion succeeds, so publishes cannot attach to that key.
      const [released, last] = await db.batch([
        db.prepare(`
          ${remove} AND (?3 IS NULL OR EXISTS (
            SELECT 1 FROM drive_entries WHERE object_key = ?3 AND account_id = ?1 AND id <> ?2
          ))
        `).bind(accountId, id, objectKey),
        db.prepare(`SELECT object_key FROM drive_entries WHERE ${claimed}`).bind(accountId, id, objectKey)
      ]);
      signals.d1(released.meta);
      signals.d1(last.meta);
      if (objectKey !== null && last.results.length) {
        await storage.request<null>(objectKey, 'DELETE');
        const { meta } = await db.prepare(remove).bind(accountId, id, objectKey).run();
        signals.d1(meta);
      }
    } catch {
      failures++;
    }
  }
  return { processed: results.length, failures };
}
