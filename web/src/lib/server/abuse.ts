import type { ReportReason } from '$lib/shares';

export type AbuseTarget = 'share' | 'file' | 'account';
export const shareKeyPattern = /^[a-f0-9]{64}$/;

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

function hex(bytes: Uint8Array) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function newShareKey() {
  return hex(crypto.getRandomValues(new Uint8Array(32)));
}

export async function shareKeyHash(key: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
  return hex(new Uint8Array(digest));
}

export class Abuse {
  constructor(private readonly db: D1Database) {}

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
    const key = newShareKey();
    const now = Date.now();
    const result = await this.db.prepare(`
      INSERT INTO drive_shares (id, key_hash, account_id, file_id, expires_at)
      SELECT ?1, ?2, account_id, id, ?5 FROM drive_shareable_files
      WHERE account_id = ?3 AND id = ?4
        AND NOT EXISTS (SELECT 1 FROM drive_shares WHERE account_id = ?3 AND file_id = ?4
          AND created_at IS NULL AND revoked_at IS NULL AND expires_at > ?6)
    `).bind(id, await shareKeyHash(key), accountId, fileId, now + shareLifetime, now).run();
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

  async report(id: string, keyHash: string, requestId: string, reason: ReportReason) {
    const result = await this.db.prepare(`
      INSERT INTO drive_abuse_reports (request_id, share_id, reason, created_at)
      SELECT ?4, s.id, ?5, ?3 ${readableShare}
        AND (SELECT count(*) FROM drive_abuse_reports WHERE share_id = s.id AND reason = ?5 AND created_at > ?3 - 60000) < 10
    `).bind(id, keyHash, Date.now(), requestId, reason).run();
    return result.meta.changes !== 0;
  }

  inbox(requestId: string | null) {
    return this.db.prepare(`
      SELECT r.request_id AS requestId, r.reason, r.created_at AS createdAt, r.notified_at AS notifiedAt,
        s.id AS shareId, s.account_id AS accountId, coalesce(r.entry_id, s.file_id) AS fileId
      FROM drive_abuse_reports r JOIN drive_shares s ON s.id = r.share_id
      WHERE (?1 IS NULL OR r.request_id = ?1) ORDER BY r.created_at DESC LIMIT 50
    `).bind(requestId).all<AbuseReport>();
  }

  async moderate(target: AbuseTarget, accountId: string, id: string, disabled: boolean, requestId: string) {
    // The audit record is the state transition. A single statement serializes changes and no-op retries.
    const exists = {
      account: 'SELECT 1 WHERE ?2 = ?3',
      file: "SELECT 1 FROM drive_entries WHERE account_id = ?2 AND id = ?3 AND kind = 'file'",
      share: 'SELECT 1 FROM drive_shares WHERE account_id = ?2 AND id = ?3'
    }[target];
    const row = await this.db.prepare(`
      INSERT INTO drive_abuse_actions (target, account_id, target_id, disabled, actor, request_id, created_at)
      SELECT ?1, ?2, ?3, ?4, 'preview-operator', ?5, ?6
      WHERE EXISTS (${exists}) AND ?4 <> coalesce((
        SELECT disabled FROM drive_abuse_actions WHERE target = ?1 AND account_id = ?2 AND target_id = ?3
        ORDER BY seq DESC LIMIT 1
      ), 0) RETURNING seq
    `).bind(target, accountId, id, Number(disabled), requestId, Date.now()).first();
    if (!row) {
      const found = await this.db.prepare(`SELECT EXISTS (${exists}) AS found WHERE ?1 IS NOT NULL`)
        .bind(target, accountId, id).first<number>('found');
      if (!found) return null;
    }
    const repeatInfringerCount = await this.db.prepare(`
      SELECT count(DISTINCT CASE WHEN a.target = 'share' THEN s.file_id ELSE a.target_id END) AS count
      FROM drive_abuse_actions a LEFT JOIN drive_shares s
        ON a.target = 'share' AND s.id = a.target_id AND s.account_id = a.account_id
      WHERE a.account_id = ? AND a.disabled = 1 AND a.target IN ('share', 'file')
    `).bind(accountId).first<number>('count');
    return { changed: !!row, repeatInfringerCount };
  }

  async notify(url: URL, secret: string, now: number) {
    const { results } = await this.db.prepare(`UPDATE drive_abuse_reports SET retry_at = ?2
      WHERE request_id IN (SELECT request_id FROM drive_abuse_reports WHERE notified_at IS NULL AND retry_at <= ?1
        ORDER BY (reason = 'child-safety') DESC, retry_at, created_at LIMIT 20) RETURNING request_id AS requestId`)
      .bind(now, now + 60_000).all<{ requestId: string }>();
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
}
