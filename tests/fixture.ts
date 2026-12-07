import type { DatabaseSync } from 'node:sqlite';
import { CONTENT_COLUMNS, contentSha } from '../src/db/contentSha.ts';
import { nowIso } from '../src/db/time.ts';

const TS = '2026-12-04T10:00:00.000Z';
let n = 0;

/** Inserts an entry with valid defaults; overrides win. Returns the final row values. */
export function insertEntry(db: DatabaseSync, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  n++;
  const row: Record<string, unknown> = {
    id: `01TEST${String(n).padStart(20, '0')}`,
    ref: `KI-${n}`,
    category: 'known_issue',
    title: 'A title',
    summary: 'A summary',
    body: '',
    status: 'open',
    severity: null,
    applies_paths: '[]',
    applies_versions: null,
    ext: '{}',
    evidence: '[]',
    tags: '[]',
    components: '[]',
    superseded_by: null,
    archived_at: null,
    created_at: TS, created_by: 'test', updated_at: TS, updated_by: 'test',
    ...overrides,
  };
  if (row.content_sha === undefined) row.content_sha = contentSha(CONTENT_COLUMNS.map((c) => row[c]));
  const cols = Object.keys(row);
  db.prepare(`INSERT INTO entries (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`)
    .run(...(Object.values(row) as never[]));
  return row;
}

/** Updates an entry: recomputes content_sha, bumps revision (unless given) and updated_at. */
export function updateEntry(db: DatabaseSync, id: string, patch: Record<string, unknown>): void {
  const old = db.prepare('SELECT * FROM entries WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  if (!old) throw new Error(`no entry ${id}`);
  const row: Record<string, unknown> = { ...old, ...patch };
  row.content_sha = shaWith(db, id, patch);
  if (patch.revision === undefined) row.revision = (old.revision as number) + 1;
  if (patch.updated_at === undefined) row.updated_at = nowIso();
  const cols = Object.keys(patch).concat(['content_sha', 'revision', 'updated_at'])
    .filter((c, i, a) => a.indexOf(c) === i);
  db.prepare(`UPDATE entries SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`)
    .run(...(cols.map((c) => row[c]) as never[]), id);
}

/** The content_sha the entry would have after applying patch. */
export function shaWith(db: DatabaseSync, id: string, patch: Record<string, unknown> = {}): string {
  const old = db.prepare('SELECT * FROM entries WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  if (!old) throw new Error(`no entry ${id}`);
  const row: Record<string, unknown> = { ...old, ...patch };
  return contentSha(CONTENT_COLUMNS.map((c) => row[c]));
}

/** Inserts an approve-decision approvals row with valid defaults. Returns its id. */
export function approve(db: DatabaseSync, a: {
  entryId: string; revision: number; baseSha: string; kind: 'transition' | 'governed_edit';
  toStatus?: string; resultSha?: string; expiresAt?: string; authorizedUntil?: string; scope?: unknown;
}): number {
  const r = db.prepare(`INSERT INTO approvals (entry_id, revision, base_sha, result_sha, kind, to_status, decision,
      approver, rationale, scope, expires_at, authorized_until, approved_at)
      VALUES (?, ?, ?, ?, ?, ?, 'approve', 'owner', 'test approval', ?, ?, ?, ?)`)
    .run(a.entryId, a.revision, a.baseSha, a.resultSha ?? null, a.kind, a.toStatus ?? null, JSON.stringify(a.scope ?? {}),
      a.expiresAt ?? null, a.authorizedUntil ?? null, nowIso());
  return Number(r.lastInsertRowid);
}
