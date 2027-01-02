import { ok, problem, type Entry, type FolderId, type LibraryListing, type Member, type Result, type SearchListing, type UploadInput } from '../drive.ts';
import { nameOf, validId } from './entry-input.ts';
import { containsPattern } from './search.ts';
import { Signals } from './signals.ts';

const PAGE_SIZE = 50;
const columns = 'id, parent_id AS parent, name, kind, size, added_at AS addedAt, modified_at AS modifiedAt, object_key IS NOT NULL AS stored';
// Limit the count and byte sum to the account's pending uploads. The database's own time orders two reads.
const storageUsage = `
  SELECT coalesce((SELECT bytes FROM drive_usage WHERE account_id = ?1), 0) AS used,
    coalesce(sum(pending_size), 0) AS reserved, count(*) AS pending,
    CAST(unixepoch('subsec') * 1000 AS INTEGER) AS readAt
  FROM drive_entries INDEXED BY drive_pending_uploads
  WHERE account_id = ?1 AND pending_size IS NOT NULL
`;

type Row = Omit<Entry, 'kind' | 'stored' | 'moderated'> & { kind: 'folder' | 'file'; size: number; addedAt: number; stored: 0 | 1; moderated?: 0 | 1 };
type TransferRow = Row & { objectKey: string; pendingSize: number | null };
type PendingUpload = Pick<UploadInput, 'id' | 'name' | 'size'>;
export type StorageUsage = { used: number; reserved: number; readAt: number };
type ReservationFailure = 'duplicate' | 'quota' | 'pendingUploadsFull';
type Position = { addedAt: number; id: string };
export type LibraryPage = Position & { direction: 'after' | 'before' };

export function parseLibraryPage(params: URLSearchParams): Result<LibraryPage | undefined> {
  const after = params.getAll('after');
  const before = params.getAll('before');
  if (!after.length && !before.length) return ok(undefined);
  if (after.length + before.length !== 1) return problem('invalid');
  const match = /^(\d{1,15})\.([\da-f-]{36})$/.exec(after[0] ?? before[0]);
  if (!match || !validId(match[2])) return problem('invalid');
  return ok({ direction: after.length ? 'after' : 'before', addedAt: Number(match[1]), id: match[2] });
}

function cursor(row: Position) {
  return `${row.addedAt}.${row.id}`;
}

function entry({ id, name, parent, modifiedAt, kind, size, stored, moderated }: Row): Entry {
  const base = { id, name, parent, modifiedAt };
  return kind === 'file' ? {
    ...base, kind, size,
    ...(stored ? { stored: true as const } : {}),
    ...(moderated ? { moderated: true as const } : {})
  } : { ...base, kind };
}

function writeProblem(error: unknown): Result<never> {
  // D1 wraps SQLite's trigger and unique-index errors in an Error.
  const message = error instanceof Error ? error.message : '';
  if (message.includes('drive_account_closed')) return problem('accountClosed');
  if (message.includes('drive_invalid_parent')) return problem('missing');
  if (message.includes('drive_folder_cycle')) return problem('folderCycle');
  if (message.includes('UNIQUE constraint failed: index') && message.includes('drive_sibling_name')) {
    return problem('duplicate');
  }
  throw error;
}

export class Library {
  private readonly db: D1Database;
  private readonly accountId: Member['accountId'];

  private readonly signals: Signals;

  constructor(db: D1Database, accountId: Member['accountId'], signals = new Signals()) {
    this.db = db;
    this.accountId = accountId;
    this.signals = signals;
  }

  private async first<T>(statement: D1PreparedStatement) {
    const result = await statement.all<T>();
    this.signals.d1(result.meta);
    return result.results[0] ?? null;
  }

  async enroll(cap: number) {
    // Authentication happens before this write. A returning account consumes the same seat.
    return !!await this.first<{ account_id: string }>(this.db.prepare(`
      INSERT INTO drive_beta_members (account_id)
      SELECT ?1 WHERE EXISTS (SELECT 1 FROM drive_beta_members WHERE account_id = ?1)
        OR (SELECT count(*) FROM drive_beta_members) < ?2
      ON CONFLICT (account_id) DO UPDATE SET account_id = excluded.account_id
      RETURNING account_id
    `).bind(this.accountId, cap));
  }

  async enrolled() {
    return !!await this.first(this.db.prepare('SELECT 1 FROM drive_beta_members WHERE account_id = ?')
      .bind(this.accountId));
  }

  async previewAccess(requiresEnrollment: boolean) {
    return !!await this.first(this.db.prepare(`
      SELECT 1 WHERE NOT EXISTS (
        SELECT 1 FROM drive_disabled WHERE target = 'account' AND account_id = ?1 AND target_id = ?1
      ) AND (?2 = 0 OR EXISTS (
        SELECT 1 FROM drive_beta_members WHERE account_id = ?1
      ))
    `).bind(this.accountId, requiresEnrollment ? 1 : 0));
  }

  async storageUsage() {
    const usage = await this.first<StorageUsage>(
      this.db.prepare(storageUsage).bind(this.accountId)
    );
    if (!usage) throw new Error('Missing storage totals');
    return { used: usage.used, reserved: usage.reserved, readAt: usage.readAt };
  }

  async find(id: string): Promise<Result<Entry>> {
    const row = await this.first<Row>(this.db.prepare(`SELECT ${columns} FROM drive_entries WHERE account_id = ? AND id = ? AND pending_size IS NULL AND trash_root IS NULL`)
      .bind(this.accountId, id));
    return row ? ok(entry(row)) : problem('missing');
  }

  async list(
    folder: FolderId, page?: LibraryPage, { foldersOnly = false, includePending = false } = {}
  ): Promise<Result<LibraryListing & { pendingUploads: PendingUpload[]; usage: StorageUsage }>> {
    const backwards = page?.direction === 'before';
    const direction = backwards ? 'ASC' : 'DESC';
    const boundary = page ? `AND (added_at, id) ${backwards ? '>' : '<'} (?, ?)` : '';
    const list = this.db.prepare(`
      SELECT ${columns},
        EXISTS (SELECT 1 FROM drive_disabled d WHERE d.target = 'file' AND d.account_id = drive_entries.account_id AND d.target_id = drive_entries.id) AS moderated
      FROM drive_entries
      WHERE account_id = ? AND parent_id IS ? AND pending_size IS NULL AND trash_root IS NULL ${foldersOnly ? "AND kind = 'folder'" : ''} ${boundary}
      ORDER BY added_at ${direction}, id ${direction} LIMIT ?
    `).bind(this.accountId, folder, ...(page ? [page.addedAt, page.id] : []), PAGE_SIZE + 1);
    const path = this.db.prepare(`
      WITH RECURSIVE path(id, name, parent_id, depth) AS (
        SELECT id, name, parent_id, 0 FROM drive_entries
        WHERE account_id = ? AND id = ? AND kind = 'folder' AND trash_root IS NULL
        UNION ALL
        SELECT entry.id, entry.name, entry.parent_id, path.depth + 1
        FROM drive_entries AS entry JOIN path ON entry.id = path.parent_id
        WHERE entry.account_id = ?
      )
      SELECT id, name FROM path ORDER BY depth DESC
    `).bind(this.accountId, folder, this.accountId);
    // Return the quota totals with the page so a folder load needs no second usage query.
    const totals = this.db.prepare(storageUsage).bind(this.accountId);
    const statements = [list, path, totals];
    if (includePending) {
      statements.push(this.db.prepare(`
        SELECT id, name, pending_size AS size FROM drive_entries INDEXED BY drive_pending_uploads
        WHERE account_id = ? AND parent_id IS ? AND pending_size IS NOT NULL
      `).bind(this.accountId, folder));
    }
    const results = await this.db.batch<Record<string, unknown>>(statements);
    for (const result of results) this.signals.d1(result.meta);
    const [listed, walked, measured, pending] = results;
    if (folder && !walked.results.length) return problem('missing');

    const rows = listed.results as Row[];
    const hasMore = rows.length > PAGE_SIZE;
    if (hasMore) rows.pop();
    if (backwards) rows.reverse();
    const first = rows[0] ?? page;
    const last = rows.at(-1) ?? page;
    const measuredUsage = measured.results[0] as StorageUsage | undefined;
    if (!measuredUsage) throw new Error('Missing storage totals');
    const usage = { used: measuredUsage.used, reserved: measuredUsage.reserved, readAt: measuredUsage.readAt };
    return ok({
      entries: rows.map(entry),
      path: walked.results as LibraryListing['path'],
      used: usage.used,
      usage,
      pendingUploads: (pending?.results ?? []) as PendingUpload[],
      previous: first && (backwards ? hasMore : !!page) ? cursor(first) : null,
      next: last && (backwards ? !!page : hasMore) ? cursor(last) : null
    });
  }

  // Name search over this member's visible entries only: no other account's rows and no storage listing.
  // Hits page by the same (added_at, id) cursor as a folder listing, and each carries its folder path.
  async search(query: string, page?: LibraryPage): Promise<Result<SearchListing>> {
    const backwards = page?.direction === 'before';
    const direction = backwards ? 'ASC' : 'DESC';
    const boundary = page ? `AND (added_at, id) ${backwards ? '>' : '<'} (?, ?)` : '';
    const hits = (select: string) => `
      SELECT ${select} FROM drive_entries
      WHERE account_id = ? AND pending_size IS NULL AND trash_root IS NULL AND name LIKE ? ESCAPE '\\' ${boundary}
      ORDER BY added_at ${direction}, id ${direction} LIMIT ?`;
    const bindings = [this.accountId, containsPattern(query), ...(page ? [page.addedAt, page.id] : []), PAGE_SIZE + 1];
    const listed = this.db.prepare(hits(columns)).bind(...bindings);
    // Walk each hit's ancestors in the same batch so a search is one D1 round trip.
    const walked = this.db.prepare(`
      WITH RECURSIVE hits(id, parent_id) AS (${hits('id, parent_id')}),
      walk(hit, id, name, parent_id, depth) AS (
        SELECT hits.id, parent.id, parent.name, parent.parent_id, 0 FROM hits
        JOIN drive_entries AS parent ON parent.account_id = ? AND parent.id = hits.parent_id
        UNION ALL
        SELECT walk.hit, entry.id, entry.name, entry.parent_id, walk.depth + 1 FROM walk
        JOIN drive_entries AS entry ON entry.account_id = ? AND entry.id = walk.parent_id
      )
      SELECT hit, id, name FROM walk ORDER BY hit, depth DESC
    `).bind(...bindings, this.accountId, this.accountId);
    const results = await this.db.batch<Record<string, unknown>>([listed, walked]);
    for (const result of results) this.signals.d1(result.meta);
    const rows = results[0].results as Row[];
    const hasMore = rows.length > PAGE_SIZE;
    if (hasMore) rows.pop();
    if (backwards) rows.reverse();
    const paths = new Map<string, { id: string; name: string }[]>();
    for (const { hit, id, name } of results[1].results as { hit: string; id: string; name: string }[]) {
      paths.set(hit, [...paths.get(hit) ?? [], { id, name }]);
    }
    const first = rows[0] ?? page;
    const last = rows.at(-1) ?? page;
    return ok({
      query,
      hits: rows.map((row) => ({ ...entry(row), path: paths.get(row.id) ?? [] })),
      previous: first && (backwards ? hasMore : !!page) ? cursor(first) : null,
      next: last && (backwards ? !!page : hasMore) ? cursor(last) : null
    });
  }

  async createFolder(parent: FolderId, name: string) {
    return this.insert(crypto.randomUUID(), parent, name, 'folder', 0);
  }

  // Called after the storage adapter confirms the file exists.
  async recordFile(input: { id: string; parent: FolderId; name: string; size: number }): Promise<Result<Entry>> {
    if (!validId(input.id) || !Number.isSafeInteger(input.size) || input.size < 0) return problem('invalid');
    return this.insert(input.id, input.parent, input.name, 'file', input.size);
  }

  private async insert(id: string, parent: FolderId, raw: string, kind: 'folder' | 'file', size: number) {
    const name = nameOf(raw);
    if (!name) return problem('invalid');
    const now = Date.now();
    return this.write(this.db.prepare(`
      INSERT INTO drive_entries (account_id, id, parent_id, name, kind, size, added_at, modified_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM drive_entries WHERE account_id = ? AND id = ?)
      RETURNING ${columns}
    `).bind(this.accountId, id, parent, name, kind, size, now, now, this.accountId, id), async () => {
      const prior = await this.find(id);
      if (kind === 'file' && prior.ok && prior.value.kind === 'file' && prior.value.size === size) return prior;
      return problem('duplicate');
    });
  }

  async transfer(id: string) {
    return this.first<TransferRow>(this.db.prepare(`
      SELECT ${columns}, object_key AS objectKey, pending_size AS pendingSize
      FROM drive_entries WHERE account_id = ? AND id = ? AND object_key IS NOT NULL
    `).bind(this.accountId, id));
  }

  async downloadable(id: string, now: number) {
    return this.first<Pick<TransferRow, 'name' | 'size' | 'objectKey' | 'parent'>>(this.db.prepare(`
      SELECT name, size, parent_id AS parent, object_key AS objectKey FROM drive_entries AS e
      WHERE account_id = ?1 AND id = ?2 AND object_key IS NOT NULL AND pending_size IS NULL
        AND trash_root IS NULL AND purge_attempt_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM drive_closures c WHERE c.account_id = e.account_id AND c.delete_after <= ?3)
        AND NOT EXISTS (SELECT 1 FROM drive_disabled d
          WHERE d.target = 'file' AND d.account_id = e.account_id AND d.target_id = e.id)
    `).bind(this.accountId, id, now));
  }

  async reserve(input: UploadInput, objectKey: string, storageLimit: number | null = null) {
    const now = Date.now();
    // D1 serializes writes. Read retained and pending bytes inside the insert so
    // different upload Durable Objects cannot both spend the same headroom.
    const reserve = this.db.prepare(`
      WITH usage AS (${storageUsage})
      INSERT INTO drive_entries (account_id, id, parent_id, name, kind, size, added_at, modified_at, object_key, pending_size)
      SELECT ?1, ?2, ?3, ?4, 'file', 0, ?5, ?5, ?6, ?7
      WHERE NOT EXISTS (SELECT 1 FROM drive_entries WHERE account_id = ?1 AND id = ?2)
        AND (SELECT pending FROM usage) < 16
        AND (?8 IS NULL OR (SELECT used + reserved FROM usage) + ?7 <= ?8)
      RETURNING ${columns}
    `).bind(this.accountId, input.id, input.parent, input.name, now, objectKey, input.size, storageLimit);
    const rejection = this.db.prepare(`
      WITH usage AS (${storageUsage})
      SELECT CASE
        WHEN EXISTS (SELECT 1 FROM drive_entries WHERE account_id = ?1 AND id = ?2) THEN 'duplicate'
        WHEN ?3 IS NOT NULL AND used + reserved + ?4 > ?3 THEN 'quota'
        ELSE 'pendingUploadsFull'
      END AS reason FROM usage
    `).bind(this.accountId, input.id, storageLimit, input.size);
    return this.writeEntry(async () => {
      const [inserted, rejected] = await this.db.batch<Row | { reason: ReservationFailure }>([reserve, rejection]);
      this.signals.d1(inserted.meta);
      this.signals.d1(rejected.meta);
      const row = inserted.results[0];
      if (row && 'id' in row) return ok(entry(row));
      const failure = rejected.results[0];
      if (!failure || !('reason' in failure)) throw new Error('Missing reservation outcome');
      return problem(failure.reason);
    });
  }

  async referencesObject(objectKey: string) {
    return !!await this.first(this.db.prepare('SELECT 1 FROM drive_entries WHERE object_key = ? LIMIT 1')
      .bind(objectKey));
  }

  async publish(id: string, hash: string | null = null, reuseOnly = false): Promise<Result<Entry> & { objectKey?: string }> {
    try {
      // Resolve and attach the winning key in one statement. A concurrent publish
      // can reuse it, and a key whose last reference is claimed for purge cannot win.
      const [published, activated] = await this.db.batch<Row & { objectKey: string }>([
        this.db.prepare(`
          WITH reusable AS MATERIALIZED (
            SELECT object_key FROM drive_entries
            WHERE account_id = ?1 AND content_hash = ?3 AND purge_attempt_at IS NULL
              AND pending_size IS NULL AND object_key IS NOT NULL
              AND size = (SELECT pending_size FROM drive_entries WHERE account_id = ?1 AND id = ?2)
            LIMIT 1
          )
          UPDATE drive_entries SET size = pending_size, pending_size = NULL, modified_at = ?4,
            content_hash = ?3, object_key = coalesce((SELECT object_key FROM reusable), object_key)
          WHERE account_id = ?1 AND id = ?2 AND pending_size IS NOT NULL
            AND (?5 = 0 OR EXISTS (SELECT 1 FROM reusable))
          RETURNING ${columns}, object_key AS objectKey
        `).bind(this.accountId, id, hash, Date.now(), Number(reuseOnly)),
        this.db.prepare(`
          UPDATE drive_usage SET activated = 1 WHERE account_id = ? AND activated = 0 AND EXISTS (
            SELECT 1 FROM drive_entries WHERE account_id = ? AND id = ?
              AND object_key IS NOT NULL AND pending_size IS NULL
          )
        `).bind(this.accountId, this.accountId, id)
      ]);
      this.signals.d1(published.meta);
      this.signals.d1(activated.meta);
      if (activated.meta.changes === 1) this.signals.activation();
      const row = published.results[0];
      if (!row) return reuseOnly ? problem('incomplete') : this.find(id);
      this.signals.upload('completed', row.size);
      return { ...ok(entry(row)), objectKey: row.objectKey };
    } catch (error) {
      return writeProblem(error);
    }
  }

  async discard(id: string) {
    const result = await this.db.prepare(`
      DELETE FROM drive_entries WHERE account_id = ? AND id = ? AND pending_size IS NOT NULL
    `).bind(this.accountId, id).run();
    this.signals.d1(result.meta);
    return result.meta.changes > 0;
  }

  async rename(id: string, raw: string) {
    const name = nameOf(raw);
    if (!name) return problem('invalid');
    return this.write(this.db.prepare(`
      UPDATE drive_entries SET name = ?, modified_at = CASE WHEN name = ? THEN modified_at ELSE ? END
      WHERE account_id = ? AND id = ? AND pending_size IS NULL AND trash_root IS NULL RETURNING ${columns}
    `).bind(name, name, Date.now(), this.accountId, id));
  }

  async move(id: string, parent: FolderId) {
    return this.write(this.db.prepare(`
      UPDATE drive_entries SET parent_id = ?, modified_at = CASE WHEN parent_id IS ? THEN modified_at ELSE ? END
      WHERE account_id = ? AND id = ? AND pending_size IS NULL AND trash_root IS NULL RETURNING ${columns}
    `).bind(parent, parent, Date.now(), this.accountId, id));
  }

  private write(statement: D1PreparedStatement, noRow = async (): Promise<Result<Entry>> => problem('missing')) {
    return this.writeEntry(async () => {
      const row = await this.first<Row>(statement);
      return row ? ok(entry(row)) : noRow();
    });
  }

  private async writeEntry(write: () => Promise<Result<Entry>>) {
    try {
      return await write();
    } catch (error) {
      return writeProblem(error);
    }
  }
}
