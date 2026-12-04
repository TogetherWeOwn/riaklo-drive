import { ok, problem, type Entry, type FolderId, type LibraryListing, type Member, type Result, type UploadInput } from '../drive.ts';
import { nameOf, validId } from './entry-input.ts';
import { Signals } from './signals.ts';

const PAGE_SIZE = 50;
const columns = 'id, parent_id AS parent, name, kind, size, added_at AS addedAt, modified_at AS modifiedAt, object_key IS NOT NULL AS stored';

type Row = Omit<Entry, 'kind' | 'stored'> & { kind: 'folder' | 'file'; size: number; addedAt: number; stored: 0 | 1 };
type TransferRow = Row & { objectKey: string; pendingSize: number | null };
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

function entry({ id, name, parent, modifiedAt, kind, size, stored }: Row): Entry {
  const base = { id, name, parent, modifiedAt };
  return kind === 'file' ? { ...base, kind, size, ...(stored ? { stored: true as const } : {}) } : { ...base, kind };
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

  async find(id: string): Promise<Result<Entry>> {
    const row = await this.first<Row>(this.db.prepare(`SELECT ${columns} FROM drive_entries WHERE account_id = ? AND id = ? AND pending_size IS NULL AND trash_root IS NULL`)
      .bind(this.accountId, id));
    return row ? ok(entry(row)) : problem('missing');
  }

  async list(folder: FolderId, page?: LibraryPage, foldersOnly = false): Promise<Result<LibraryListing>> {
    const backwards = page?.direction === 'before';
    const direction = backwards ? 'ASC' : 'DESC';
    const boundary = page ? `AND (added_at, id) ${backwards ? '>' : '<'} (?, ?)` : '';
    const list = this.db.prepare(`
      SELECT ${columns} FROM drive_entries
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
    const usage = this.db.prepare('SELECT bytes FROM drive_usage WHERE account_id = ?').bind(this.accountId);
    const [listed, walked, measured] = await this.db.batch<Record<string, unknown>>([list, path, usage]);
    for (const result of [listed, walked, measured]) this.signals.d1(result.meta);
    if (folder && !walked.results.length) return problem('missing');

    const rows = listed.results as Row[];
    const hasMore = rows.length > PAGE_SIZE;
    if (hasMore) rows.pop();
    if (backwards) rows.reverse();
    const first = rows[0] ?? page;
    const last = rows.at(-1) ?? page;
    return ok({
      entries: rows.map(entry),
      path: walked.results as LibraryListing['path'],
      used: Number(measured.results[0]?.bytes ?? 0),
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
    return this.first<Pick<TransferRow, 'name' | 'size' | 'objectKey'>>(this.db.prepare(`
      SELECT name, size, object_key AS objectKey FROM drive_entries AS e
      WHERE account_id = ?1 AND id = ?2 AND object_key IS NOT NULL AND pending_size IS NULL
        AND trash_root IS NULL AND purge_attempt_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM drive_closures c WHERE c.account_id = e.account_id AND c.delete_after <= ?3)
    `).bind(this.accountId, id, now));
  }

  async pending(folder: FolderId) {
    const { results, meta } = await this.db.prepare(`
      SELECT id, name, pending_size AS size FROM drive_entries
      WHERE account_id = ? AND parent_id IS ? AND pending_size IS NOT NULL
    `).bind(this.accountId, folder).all<Pick<UploadInput, 'id' | 'name' | 'size'>>();
    this.signals.d1(meta);
    return results;
  }

  async reserve(input: UploadInput, objectKey: string) {
    const now = Date.now();
    // Keep the reservation count proportional to pending uploads as the library grows.
    return this.write(this.db.prepare(`
      INSERT INTO drive_entries (account_id, id, parent_id, name, kind, size, added_at, modified_at, object_key, pending_size)
      SELECT ?, ?, ?, ?, 'file', 0, ?, ?, ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM drive_entries WHERE account_id = ? AND id = ?)
        AND (
          SELECT count(*) FROM drive_entries INDEXED BY drive_pending_uploads
          WHERE account_id = ? AND pending_size IS NOT NULL
        ) < 16
      RETURNING ${columns}
    `).bind(this.accountId, input.id, input.parent, input.name, now, now, objectKey, input.size,
      this.accountId, input.id, this.accountId), async () => {
      const prior = await this.find(input.id);
      return problem(prior.ok ? 'duplicate' : 'pendingUploadsFull');
    });
  }

  async publish(id: string) {
    try {
      const [published, activated] = await this.db.batch<Row>([
        this.db.prepare(`
          UPDATE drive_entries SET size = pending_size, pending_size = NULL, modified_at = ?
          WHERE account_id = ? AND id = ? AND pending_size IS NOT NULL RETURNING ${columns}
        `).bind(Date.now(), this.accountId, id),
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
      if (!row) return this.find(id);
      this.signals.upload('completed', row.size);
      return ok(entry(row));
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

  private async write(statement: D1PreparedStatement, noRow = async (): Promise<Result<Entry>> => problem('missing')) {
    try {
      const row = await this.first<Row>(statement);
      return row ? ok(entry(row)) : noRow();
    } catch (error) {
      return writeProblem(error);
    }
  }
}
