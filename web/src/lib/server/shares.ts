import { defaultShareHours, shareExpiry, type ReportReason } from '#lib/shares.ts';
import { newShareKey, shareKeyHash } from './abuse';

const pageSize = 50;
const maxLinks = 100;
const maxReportsPerHour = 30;

type ShareItem = { id: string; name: string; kind: 'file' | 'folder' };
type ShareFile = { name: string; objectKey: string; size: number };
type ShareLink = { id: string; secretHash: string };

export function expiryHours(value: FormDataEntryValue | null) {
  if (value === null) return defaultShareHours;
  return shareExpiry.find(({ hours }) => String(hours) === value)?.hours;
}

const visible = `e.trash_root IS NULL AND e.pending_size IS NULL AND e.purge_attempt_at IS NULL
  AND (e.kind = 'folder' OR e.object_key IS NOT NULL)`;
const fileAllowed = `NOT EXISTS (
  SELECT 1 FROM drive_disabled d WHERE d.target = 'file' AND d.account_id = e.account_id AND d.target_id = e.id
)`;
const accountAllowed = `NOT EXISTS (
  SELECT 1 FROM drive_disabled d WHERE d.target = 'account' AND d.account_id = s.account_id AND d.target_id = s.account_id
)`;
const linkAllowed = `NOT EXISTS (
  SELECT 1 FROM drive_disabled d WHERE d.target = 'share' AND d.account_id = s.account_id AND d.target_id = s.id
)`;

// Start at the requested item and walk toward the shared root using only the
// share's account. No recursive scan of the owner's library is needed.
const scoped = `
  WITH RECURSIVE link AS (
    SELECT s.* FROM drive_shares s
    WHERE s.id = ?1 AND s.key_hash = ?2 AND s.created_at IS NOT NULL AND s.revoked_at IS NULL AND s.expires_at > ?4
      AND NOT EXISTS (SELECT 1 FROM drive_closures WHERE account_id = s.account_id)
      AND ${accountAllowed} AND ${linkAllowed}
  ), lineage(id, parent_id) AS (
    SELECT e.id, e.parent_id FROM link s JOIN drive_entries e
      ON e.account_id = s.account_id AND e.id = coalesce(?3, s.file_id)
    WHERE ${visible} AND ${fileAllowed}
    UNION ALL
    SELECT e.id, e.parent_id FROM lineage p CROSS JOIN link s JOIN drive_entries e
      ON e.account_id = s.account_id AND e.id = p.parent_id
    WHERE p.id <> s.file_id AND ${visible}
  ), target AS (
    SELECT e.*, s.file_id AS share_root FROM link s JOIN drive_entries e
      ON e.account_id = s.account_id AND e.id = coalesce(?3, s.file_id)
    WHERE EXISTS (SELECT 1 FROM lineage WHERE id = s.file_id)
  )
`;

export class Shares {
  // D1 uses the primary for queries issued without the Sessions API.
  constructor(private readonly db: D1Database) {}

  async create(account: string, entry: string, hours: number, now: number) {
    const id = crypto.randomUUID();
    const key = newShareKey();
    const expiresAt = now + hours * 3_600_000;
    const created = await this.db.prepare(`
      INSERT INTO drive_shares (id, key_hash, account_id, file_id, created_at, expires_at)
      SELECT ?1, ?2, e.account_id, e.id, ?3, ?4 FROM drive_entries e
      WHERE e.account_id = ?5 AND e.id = ?6 AND ${visible} AND ${fileAllowed}
        AND NOT EXISTS (SELECT 1 FROM drive_closures WHERE account_id = ?5)
        AND NOT EXISTS (SELECT 1 FROM drive_disabled WHERE target = 'account' AND account_id = ?5 AND target_id = ?5)
        AND (SELECT count(*) FROM drive_shares
          WHERE account_id = ?5 AND revoked_at IS NULL AND expires_at > ?3) < ?7
    `).bind(id, await shareKeyHash(key), now, expiresAt, account, entry, maxLinks).run();
    return created.meta.changes ? { url: `/share/${id}?key=${key}`, expiresAt } : null;
  }

  // Older file links have no creation time. Their owner manages them here too.
  async owned(account: string, now: number) {
    const { results } = await this.db.prepare(`
      SELECT s.id, e.name, s.expires_at AS expiresAt,
        NOT (${linkAllowed} AND ${fileAllowed} AND ${accountAllowed}) AS moderated,
        EXISTS (SELECT 1 FROM drive_closures WHERE account_id = s.account_id) AS closed
      FROM drive_shares s JOIN drive_entries e
        ON e.account_id = s.account_id AND e.id = s.file_id
      WHERE s.account_id = ? AND s.revoked_at IS NULL AND s.expires_at > ?
      ORDER BY s.created_at DESC, s.id LIMIT ?
    `).bind(account, now, maxLinks).all<{ id: string; name: string; expiresAt: number; moderated: 0 | 1; closed: 0 | 1 }>();
    return results;
  }

  async revoke(account: string, id: string, now: number) {
    const row = await this.db.prepare(`
      UPDATE drive_shares SET revoked_at = coalesce(revoked_at, ?3)
      WHERE id = ?1 AND account_id = ?2 RETURNING id
    `).bind(id, account, now).first();
    return !!row;
  }

  async expiry(link: ShareLink) {
    return this.db.prepare('SELECT expires_at AS expiresAt FROM drive_shares WHERE id = ? AND key_hash = ? AND created_at IS NOT NULL AND revoked_at IS NULL')
      .bind(link.id, link.secretHash).first<number>('expiresAt');
  }

  async view(link: ShareLink, item: string | null, after: string, now: number) {
    const [target, children] = await this.db.batch<ShareItem & { parent: string | null }>([
      this.db.prepare(`${scoped}
        SELECT id, name, kind, CASE WHEN id <> share_root THEN parent_id END AS parent FROM target
      `).bind(link.id, link.secretHash, item, now),
      this.db.prepare(`${scoped}
        SELECT e.id, e.name, e.kind FROM target p JOIN drive_entries e
          ON e.account_id = p.account_id AND e.parent_id = p.id
        WHERE p.kind = 'folder' AND e.id > ?5 AND ${visible} AND ${fileAllowed}
        ORDER BY e.id LIMIT ?6
      `).bind(link.id, link.secretHash, item, now, after, pageSize + 1)
    ]);
    const entry = target.results[0];
    if (!entry) return null;
    const entries = children.results.slice(0, pageSize);
    return { entry, entries, next: children.results.length > pageSize ? entries.at(-1)?.id : null };
  }

  download(link: ShareLink, item: string, now: number) {
    return this.db.prepare(`${scoped}
      SELECT name, size, object_key AS objectKey FROM target WHERE kind = 'file'
    `).bind(link.id, link.secretHash, item, now).first<ShareFile>();
  }

  async report(link: ShareLink, item: string | null, reason: ReportReason, now: number, requestId: string) {
    const report = await this.db.prepare(`${scoped}
      INSERT INTO drive_abuse_reports (share_id, entry_id, reason, created_at, request_id)
      SELECT ?1, id, ?5, ?4, ?6 FROM target
      WHERE (SELECT count(*) FROM drive_abuse_reports
        WHERE share_id = ?1 AND created_at > ?7
          AND (reason = 'child-safety') = (?5 = 'child-safety')) < ?8
    `).bind(link.id, link.secretHash, item, now, reason, requestId, now - 3_600_000, maxReportsPerHour).run();
    if (report.meta.changes) return 'recorded';
    return await this.view(link, item, '', now) ? 'limited' : 'missing';
  }
}
