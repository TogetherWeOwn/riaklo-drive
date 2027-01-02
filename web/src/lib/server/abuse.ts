import { MAX_RECORD_AGE_MS } from './retention.ts';
import type { ReportReason } from '#lib/shares.ts';
import { hashSecret, randomHexSecret } from './secret.ts';

export type AbuseTarget = 'share' | 'file' | 'account';
export type Staff = { actor: string; requestId: string };
export { hexSecretPattern as shareKeyPattern, randomHexSecret as newShareKey, hashSecret as shareKeyHash } from './secret.ts';

type AbuseReport = {
  requestId: string;
  reason: ReportReason;
  createdAt: number;
  notifiedAt: number | null;
  shareId: string;
  accountId: string;
  fileId: string;
};

const shareLifetime = 7 * 86400_000;
const readableShare = `
  FROM drive_shares s JOIN drive_shareable_files f ON f.account_id = s.account_id AND f.id = s.file_id
  WHERE s.id = ?1 AND s.key_hash = ?2 AND s.created_at IS NULL AND s.revoked_at IS NULL AND s.expires_at > ?3
    AND NOT EXISTS (SELECT 1 FROM drive_disabled d
      WHERE d.target = 'share' AND d.account_id = s.account_id AND d.target_id = s.id)
`;

export function isDisabled(db: D1Database, target: AbuseTarget, accountId: string, id = accountId) {
  return db.prepare('SELECT 1 FROM drive_disabled WHERE target = ? AND account_id = ? AND target_id = ?')
    .bind(target, accountId, id).first();
}

export class Abuse {
  private readonly db: D1Database;

  constructor(db: D1Database) {
    this.db = db;
  }

  async shareFile(accountId: string, fileId: string) {
    return this.db.prepare(`SELECT e.name, s.id AS shareId, s.expires_at AS expiresAt FROM drive_entries e
      LEFT JOIN drive_shares s ON s.account_id = e.account_id AND s.file_id = e.id
        AND s.created_at IS NULL AND s.revoked_at IS NULL AND s.expires_at > ?3
      WHERE e.account_id = ?1 AND e.id = ?2 AND e.object_key IS NOT NULL
        AND e.pending_size IS NULL AND e.trash_root IS NULL`).bind(accountId, fileId, Date.now())
      .first<{ name: string; shareId: string | null; expiresAt: number | null }>();
  }

  async create(accountId: string, fileId: string) {
    const id = crypto.randomUUID();
    const key = randomHexSecret();
    const now = Date.now();
    const result = await this.db.prepare(`
      INSERT INTO drive_shares (id, key_hash, account_id, file_id, expires_at)
      SELECT ?1, ?2, account_id, id, ?5 FROM drive_shareable_files
      WHERE account_id = ?3 AND id = ?4
        AND NOT EXISTS (SELECT 1 FROM drive_shares WHERE account_id = ?3 AND file_id = ?4
          AND created_at IS NULL AND revoked_at IS NULL AND expires_at > ?6)
    `).bind(id, await hashSecret(key), accountId, fileId, now + shareLifetime, now).run();
    if (result.meta.changes) return { id, key };
  }

  async revoke(accountId: string, fileId: string, id: string) {
    await this.db.prepare(`UPDATE drive_shares SET revoked_at = ?1
      WHERE account_id = ?2 AND file_id = ?3 AND id = ?4 AND created_at IS NULL AND revoked_at IS NULL AND expires_at > ?1`)
      .bind(Date.now(), accountId, fileId, id).run();
  }

  file(id: string, keyHash: string) {
    return this.db.prepare(`SELECT f.name, f.size, f.objectKey, s.expires_at AS expiresAt ${readableShare}`)
      .bind(id, keyHash, Date.now()).first<{ name: string; size: number; objectKey: string; expiresAt: number }>();
  }

  // The owner can withdraw a link while a visitor still has it open. Its key then opens nothing, but
  // it still files a report until the account's content is due for deletion.
  async reportWithdrawn(id: string, keyHash: string, item: string | null, requestId: string, reason: ReportReason) {
    const now = Date.now();
    const link = `FROM drive_shares s WHERE s.id = ?1 AND s.key_hash = ?2
      AND NOT EXISTS (SELECT 1 FROM drive_closures c WHERE c.account_id = s.account_id AND c.delete_after <= ?3)`;
    // Name the reported item only if it is still under the shared entry. Otherwise the report is about the link.
    const [report, found] = await this.db.batch([
      this.db.prepare(`
        WITH RECURSIVE lineage(id, parent_id) AS (
          SELECT e.id, e.parent_id FROM drive_shares s JOIN drive_entries e ON e.account_id = s.account_id AND e.id = ?4
          WHERE s.id = ?1
          UNION ALL
          SELECT e.id, e.parent_id FROM lineage p CROSS JOIN drive_shares s JOIN drive_entries e
            ON e.account_id = s.account_id AND e.id = p.parent_id
          WHERE s.id = ?1 AND p.id <> s.file_id
        )
        INSERT INTO drive_abuse_reports (request_id, share_id, entry_id, reason, created_at)
        SELECT ?5, s.id, CASE WHEN EXISTS (SELECT 1 FROM lineage WHERE id = s.file_id) THEN ?4 END, ?6, ?3 ${link}
          AND (SELECT count(*) FROM drive_abuse_reports WHERE share_id = s.id AND created_at > ?3 - 3600000
            AND (reason = 'child-safety') = (?6 = 'child-safety')) < 30
      `).bind(id, keyHash, now, item, requestId, reason),
      this.db.prepare(`SELECT 1 ${link}`).bind(id, keyHash, now)
    ]);
    if (report.meta.changes) return 'recorded';
    return found.results.length ? 'limited' : 'missing';
  }

  async report(id: string, keyHash: string, requestId: string, reason: ReportReason) {
    const result = await this.db.prepare(`
      INSERT INTO drive_abuse_reports (request_id, share_id, reason, created_at)
      SELECT ?4, s.id, ?5, ?3 ${readableShare}
        AND (SELECT count(*) FROM drive_abuse_reports WHERE share_id = s.id AND reason = ?5 AND created_at > ?3 - 60000) < 10
    `).bind(id, keyHash, Date.now(), requestId, reason).run();
    return result.meta.changes !== 0;
  }

  // The read and the record of who made it commit together, so a failed record returns no report.
  async inbox(reportId: string | null, { actor, requestId }: Staff, operation: 'read' | 'moderate' = 'read') {
    const matched = `FROM drive_abuse_reports r JOIN drive_shares s ON s.id = r.share_id
      WHERE (?1 IS NULL OR r.request_id = ?1) ORDER BY r.created_at DESC, r.request_id LIMIT 50`;
    const [{ results }] = await this.db.batch<AbuseReport>([
      this.db.prepare(`
        SELECT r.request_id AS requestId, r.reason, r.created_at AS createdAt, r.notified_at AS notifiedAt,
          s.id AS shareId, s.account_id AS accountId, coalesce(r.entry_id, s.file_id) AS fileId ${matched}
      `).bind(reportId),
      this.db.prepare(`
        INSERT INTO drive_staff_access (actor, operation, request_id, report_id, created_at)
        SELECT ?2, ?3, ?4, matched.request_id, ?5 FROM (SELECT 1)
        LEFT JOIN (SELECT r.request_id ${matched}) AS matched ON 1
      `).bind(reportId, actor, operation, requestId, Date.now())
    ]);
    return results;
  }

  async recordStaffAccess({ actor, requestId }: Staff, operation: 'read' | 'moderate', reportId: string | null = null) {
    await this.db.prepare(`
      INSERT INTO drive_staff_access (actor, operation, request_id, report_id, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).bind(actor, operation, requestId, reportId, Date.now()).run();
  }

  async setHold(accountId: string, fileId: string, preserve: boolean, { actor, requestId }: Staff) {
    if (preserve) {
      const inserted = await this.db.prepare(`
        INSERT INTO drive_preservation_holds (account_id, file_id, actor, request_id, created_at)
        SELECT account_id, id, ?3, ?4, ?5 FROM drive_entries
        WHERE account_id = ?1 AND id = ?2 AND kind = 'file'
        ON CONFLICT (account_id, file_id) DO NOTHING
      `).bind(accountId, fileId, actor, requestId, Date.now()).run();
      if (inserted.meta.changes) return { preserved: true };
      const exists = await this.db.prepare(
        "SELECT 1 FROM drive_entries WHERE account_id = ?1 AND id = ?2 AND kind = 'file'"
      ).bind(accountId, fileId).first();
      return exists ? { preserved: true } : null;
    }
    await this.db.prepare('DELETE FROM drive_preservation_holds WHERE account_id = ?1 AND file_id = ?2')
      .bind(accountId, fileId).run();
    return { preserved: false };
  }

  async moderate(
    target: AbuseTarget, accountId: string, id: string, disabled: boolean, { actor, requestId }: Staff,
    reason?: ReportReason, notifyMember = reason !== 'child-safety'
  ) {
    const now = Date.now();
    const recordCopyright = disabled && reason === 'copyright' && target !== 'account';
    // The insert and its trigger update enforcement and history together.
    const exists = {
      account: 'SELECT 1 WHERE ?2 = ?3',
      file: "SELECT 1 FROM drive_entries WHERE account_id = ?2 AND id = ?3 AND kind = 'file'",
      share: 'SELECT 1 FROM drive_shares WHERE account_id = ?2 AND id = ?3'
    }[target];
    const statements = [this.db.prepare(`
      INSERT INTO drive_abuse_actions (target, account_id, target_id, disabled, actor, request_id, created_at)
      SELECT ?1, ?2, ?3, ?4, ?7, ?5, ?6
      WHERE EXISTS (${exists})
        AND NOT EXISTS (SELECT 1 FROM drive_closures WHERE account_id = ?2 AND delete_after <= max(?6, unixepoch() * 1000))
        ${recordCopyright ? 'AND NOT EXISTS (SELECT 1 FROM drive_repeat_infringements WHERE account_id = ?2 AND account_closed_at IS NOT NULL)' : ''}
        AND ?4 <> EXISTS (
        SELECT 1 FROM drive_disabled WHERE target = ?1 AND account_id = ?2 AND target_id = ?3
      )
    `).bind(target, accountId, id, Number(disabled), requestId, now, actor)];
    if (recordCopyright) {
      const item = target === 'file'
        ? "SELECT account_id, id FROM drive_entries WHERE account_id = ?1 AND id = ?2 AND kind = 'file'"
        : 'SELECT account_id, file_id FROM drive_shares WHERE account_id = ?1 AND id = ?2';
      statements.push(this.db.prepare(`
        INSERT OR IGNORE INTO drive_repeat_infringements (account_id, item_id) ${item}
          AND NOT EXISTS (SELECT 1 FROM drive_repeat_infringements WHERE account_id = ?1 AND account_closed_at IS NOT NULL)
          AND EXISTS (SELECT 1 FROM drive_disabled WHERE target = ?5 AND account_id = ?1 AND target_id = ?2)
          AND (
            EXISTS (
              SELECT 1 FROM drive_abuse_actions
              WHERE request_id = ?4 AND target = ?5 AND account_id = ?1 AND target_id = ?2 AND disabled = 1 AND created_at = ?3
            )
            OR NOT EXISTS (SELECT 1 FROM drive_closures WHERE account_id = ?1 AND delete_after <= max(?3, unixepoch() * 1000))
          )
      `).bind(accountId, id, now, requestId, target));
    }
    if (notifyMember) {
      statements.push(this.db.prepare(`
        INSERT OR IGNORE INTO drive_member_notices (request_id, account_id, target, target_id, disabled, created_at)
        SELECT ?1, ?2, ?3, ?4, ?5, ?6
        WHERE EXISTS (
          SELECT 1 FROM drive_abuse_actions
          WHERE request_id = ?1 AND target = ?3 AND account_id = ?2 AND target_id = ?4 AND disabled = ?5 AND created_at = ?6
        )
      `).bind(requestId, accountId, target, id, Number(disabled), now));
    }
    const [action] = await this.db.batch(statements);
    const changed = action.meta.changes !== 0;
    if (!changed) {
      const found = await this.db.prepare(`SELECT EXISTS (${exists}) AS found WHERE ?1 IS NOT NULL`)
        .bind(target, accountId, id).first<number>('found');
      if (!found) return null;
    }
    const repeatInfringerCount = await this.db.prepare(`
      SELECT count(item) AS count FROM (
        SELECT CASE WHEN a.target = 'share' THEN s.file_id ELSE a.target_id END AS item
        FROM drive_abuse_actions a LEFT JOIN drive_shares s
          ON a.target = 'share' AND s.id = a.target_id AND s.account_id = a.account_id
        WHERE a.account_id = ?1 AND a.disabled = 1 AND a.target IN ('share', 'file')
        UNION SELECT item_id FROM drive_repeat_infringements WHERE account_id = ?1
      )
    `).bind(accountId).first<number>('count');
    return { changed, repeatInfringerCount };
  }

  async notify(url: URL, secret: string, now: number) {
    const { results } = await this.db.prepare(`UPDATE drive_abuse_reports SET retry_at = ?2
      WHERE request_id IN (SELECT request_id FROM drive_abuse_reports WHERE notified_at IS NULL AND retry_at <= ?1 AND created_at > ?3
        ORDER BY (reason = 'child-safety') DESC, retry_at, created_at LIMIT 20) RETURNING request_id AS requestId`)
      .bind(now, now + 60_000, now - MAX_RECORD_AGE_MS).all<{ requestId: string }>();
    await Promise.all(results.map(async ({ requestId }) => {
      let status: number | undefined;
      const abort = new AbortController();
      const timeout = setTimeout(() => abort.abort(), 5000);
      try {
        const response = await fetch(url, {
          method: 'POST', redirect: 'manual', signal: abort.signal,
          headers: { authorization: 'Bearer ' + secret, 'content-type': 'application/json', 'idempotency-key': requestId },
          body: JSON.stringify({ event: 'drive_abuse_report', requestId })
        });
        status = response.status;
        await response.body?.cancel();
        if (!response.ok) throw new Error('Notification rejected');
        await this.db.prepare('UPDATE drive_abuse_reports SET notified_at = ? WHERE request_id = ?')
          .bind(Date.now(), requestId).run();
      } catch (error) {
        console.error({ event: 'drive_abuse_notification_failed', requestId, status, error: error instanceof Error ? error.name : 'unknown' });
      } finally {
        clearTimeout(timeout);
      }
    }));
  }

  async notifyMembers(url: URL, secret: string, now: number) {
    const { results } = await this.db.prepare(`UPDATE drive_member_notices SET retry_at = ?2
      WHERE request_id IN (SELECT request_id FROM drive_member_notices WHERE notified_at IS NULL AND retry_at <= ?1 AND created_at > ?3
        ORDER BY retry_at, created_at LIMIT 20)
      RETURNING request_id AS requestId, account_id AS accountId, target, target_id AS targetId, disabled`)
      .bind(now, now + 60_000, now - MAX_RECORD_AGE_MS)
      .all<{ requestId: string; accountId: string; target: AbuseTarget; targetId: string; disabled: 0 | 1 }>();
    await Promise.all(results.map(async ({ requestId, accountId, target, targetId, disabled }) => {
      let status: number | undefined;
      const abort = new AbortController();
      const timeout = setTimeout(() => abort.abort(), 5000);
      try {
        const response = await fetch(url, {
          method: 'POST', redirect: 'manual', signal: abort.signal,
          headers: { authorization: 'Bearer ' + secret, 'content-type': 'application/json', 'idempotency-key': requestId },
          body: JSON.stringify({ event: 'drive_member_notice', requestId, accountId, target, targetId, disabled: disabled === 1 })
        });
        status = response.status;
        await response.body?.cancel();
        if (!response.ok) throw new Error('Member notice rejected');
        await this.db.prepare('UPDATE drive_member_notices SET notified_at = ? WHERE request_id = ?')
          .bind(Date.now(), requestId).run();
      } catch (error) {
        console.error({ event: 'drive_member_notice_failed', requestId, status, error: error instanceof Error ? error.name : 'unknown' });
      } finally {
        clearTimeout(timeout);
      }
    }));
  }
}
