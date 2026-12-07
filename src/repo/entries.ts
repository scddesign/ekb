import type { DatabaseSync } from 'node:sqlite';
import { CONTENT_COLUMNS, contentSha } from '../db/contentSha.ts';
import { nowIso } from '../db/time.ts';
import { writeAudit } from './audit.ts';
import { EkbError } from './errors.ts';
import type { Channel, Entry, EntryInput, EntryPatch } from './types.ts';
import { withTx } from './tx.ts';
import { ulid } from './ulid.ts';

type Row = Record<string, unknown>;
const JSON_COLS = ['applies_paths', 'evidence', 'ext', 'tags', 'components'];

function toEntry(row: Row): Entry {
  const out: Row = {};
  for (const [k, v] of Object.entries(row)) {
    if (k === 'ext_test_suite') continue;
    const camel = k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
    out[camel] = JSON_COLS.includes(k) ? JSON.parse(v as string) : v;
  }
  return out as unknown as Entry;
}

function strings(v: unknown): string[] {
  if (typeof v === 'string') return [v];
  if (Array.isArray(v)) return v.flatMap(strings);
  if (v && typeof v === 'object') return Object.values(v).flatMap(strings);
  return [];
}

const extText = (ext: unknown): string => strings(ext).join('\n');

/** Refuses any string, object key included, that is not well formed UTF-16 (a lone surrogate). */
function assertWellFormed(v: unknown): void {
  const bad = (s: string): boolean => !s.isWellFormed();
  if (typeof v === 'string' ? bad(v) : v && typeof v === 'object' && Object.keys(v).some(bad)) {
    throw new EkbError('VALIDATION', 'text contains a lone surrogate (not well-formed UTF-16)');
  }
  if (v && typeof v === 'object') for (const x of Object.values(v)) assertWellFormed(x);
}

function shaOf(row: Row): string {
  return contentSha(CONTENT_COLUMNS.map((c) => row[c]));
}

function getRow(db: DatabaseSync, refOrId: string): Row | undefined {
  return db.prepare('SELECT * FROM entries WHERE ref = ? OR id = ?').get(refOrId, refOrId) as Row | undefined;
}

export function getEntry(db: DatabaseSync, refOrId: string): Entry | null {
  const row = getRow(db, refOrId);
  return row ? toEntry(row) : null;
}

function requireTx(db: DatabaseSync): void {
  if (!db.isTransaction) throw new EkbError('DB_ERROR', 'no transaction', 'Call this inside withTx.');
}

export function createEntry(db: DatabaseSync, input: EntryInput, channel: Channel = 'cli'): Entry {
  return withTx(db, () => createEntryIn(db, input, channel));
}

/** createEntry's body: needs the caller's transaction, writes the entry and one audit row. */
export function createEntryIn(db: DatabaseSync, input: EntryInput, channel: Channel): Entry {
  requireTx(db);
  assertWellFormed(input);
  const cat = db.prepare('SELECT ref_prefix, initial_status FROM categories WHERE id = ?').get(input.category) as
    { ref_prefix: string; initial_status: string } | undefined;
  if (!cat) throw new EkbError('VALIDATION', `unknown category ${input.category}`);
  const max = db.prepare('SELECT max(CAST(substr(ref, ?) AS INTEGER)) AS m FROM entries WHERE category = ?')
    .get(cat.ref_prefix.length + 2, input.category) as { m: number | null };
  const now = nowIso();
  const ext = JSON.stringify(input.ext ?? {});
  const row: Row = {
    id: ulid(), ref: `${cat.ref_prefix}-${(max.m ?? 0) + 1}`, category: input.category,
    title: input.title, summary: input.summary, body: input.body ?? '',
    status: cat.initial_status, severity: input.severity ?? null, epistemic: input.epistemic ?? 'observation',
    applies_paths: JSON.stringify(input.appliesPaths ?? []), applies_versions: input.appliesVersions ?? null,
    fingerprint: input.fingerprint ?? null, source: input.source ?? null, source_key: input.sourceKey ?? null,
    evidence: JSON.stringify(input.evidence ?? []), ext,
    tags: JSON.stringify(input.tags ?? []), components: JSON.stringify(input.components ?? []),
    ext_text: extText(input.ext ?? {}), legacy_ref: input.legacyRef ?? null,
    revision: 1, last_reason: 'created',
    created_at: now, created_by: input.actor, updated_at: now, updated_by: input.actor,
    superseded_by: null, archived_at: null,
  };
  row.content_sha = shaOf(row);
  const cols = Object.keys(row);
  db.prepare(`INSERT INTO entries (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`)
    .run(...(Object.values(row) as never[]));
  writeAudit(db, { actor: input.actor, channel, entryId: row.id as string, action: 'create',
    detail: { ref: row.ref, revision: 1 } });
  return toEntry(getRow(db, row.id as string)!);
}

export function updateEntry(db: DatabaseSync, refOrId: string, expectedRevision: number, patch: EntryPatch,
  actor: string, reason: string, channel: Channel = 'cli'): Entry {
  return withTx(db, () => updateEntryIn(db, refOrId, expectedRevision, patch, actor, reason, channel));
}

/** The row after patch, with ext_text and content_sha recomputed; revision and bookkeeping untouched. */
function patched(cur: Row, patch: EntryPatch): Row {
  const row: Row = { ...cur };
  const set = (col: string, v: unknown): void => { if (v !== undefined) row[col] = v; };
  const json = (col: string, v: unknown): void => { if (v !== undefined) row[col] = JSON.stringify(v); };
  set('title', patch.title); set('summary', patch.summary); set('body', patch.body);
  set('severity', patch.severity); set('applies_versions', patch.appliesVersions);
  set('status', patch.status); set('epistemic', patch.epistemic);
  set('archived_at', patch.archivedAt); set('review_due', patch.reviewDue); set('superseded_by', patch.supersededBy); set('verified_at', patch.verifiedAt);
  json('applies_paths', patch.appliesPaths); json('evidence', patch.evidence);
  json('tags', patch.tags); json('components', patch.components);
  if (patch.ext !== undefined) { json('ext', patch.ext); row.ext_text = extText(patch.ext); }
  row.content_sha = shaOf(row);
  return row;
}

/** updateEntry's body: needs the caller's transaction, writes the update and one audit row. */
export function updateEntryIn(db: DatabaseSync, refOrId: string, expectedRevision: number, patch: EntryPatch,
  actor: string, reason: string, channel: Channel): Entry {
  requireTx(db);
  assertWellFormed([refOrId, patch, actor, reason]);
  const cur = getRow(db, refOrId);
  if (!cur) throw new EkbError('NOT_FOUND', `no entry ${refOrId}`);
  if (cur.revision !== expectedRevision) {
    throw new EkbError('STALE_REVISION', `expected revision ${expectedRevision}, current ${String(cur.revision)}`);
  }
  const row = patched(cur, patch);
  row.revision = expectedRevision + 1;
  row.last_reason = reason; row.updated_by = actor; row.updated_at = nowIso();
  const cols = ['title', 'summary', 'body', 'severity', 'applies_versions', 'status', 'epistemic', 'archived_at',
    'superseded_by', 'applies_paths', 'evidence', 'tags', 'components', 'ext', 'ext_text', 'content_sha',
    'revision', 'last_reason', 'updated_by', 'updated_at', 'verified_at', 'review_due'];
  const r = db.prepare(`UPDATE entries SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ? AND revision = ?`)
    .run(...(cols.map((c) => row[c]) as never[]), cur.id as string, expectedRevision);
  if (r.changes === 0) throw new EkbError('STALE_REVISION', `expected revision ${expectedRevision}`);
  writeAudit(db, { actor, channel, entryId: cur.id as string, action: 'update',
    detail: { ref: cur.ref, revision: row.revision, from_status: cur.status, to_status: row.status } });
  return toEntry(getRow(db, cur.id as string)!);
}

/**
 * Flags an entry for review without a new revision (ruling 2): sets review_required and clears the review stamp, so an
 * owner-reviewed entry shows as unreviewed again. It names only review columns, which the revision, content and FTS
 * triggers do not watch, so it makes no revision.
 * Needs the caller's transaction.
 */
export function flagForReviewIn(db: DatabaseSync, id: string): void {
  requireTx(db);
  const r = db.prepare(`UPDATE entries SET review_required = 1, reviewed_revision = NULL, reviewed_by = NULL, reviewed_at = NULL,
    review_note = NULL WHERE id = ?`).run(id);
  if (r.changes === 0) throw new EkbError('NOT_FOUND', `no entry ${id}`);
}

export function listRevisions(db: DatabaseSync, id: string): {
  revision: number; changedAt: string; changedBy: string; reason: string | null; snapshot: Record<string, unknown>;
}[] {
  const rows = db.prepare('SELECT revision, changed_at, changed_by, reason, snapshot FROM revisions WHERE entry_id = ? ORDER BY revision')
    .all(id) as Row[];
  return rows.map((r) => ({
    revision: r.revision as number, changedAt: r.changed_at as string, changedBy: r.changed_by as string,
    reason: r.reason as string | null, snapshot: JSON.parse(r.snapshot as string) as Record<string, unknown>,
  }));
}

/**
 * Stamps the entry reviewed at revision (design: review states). It names only review columns, so it makes no revision
 * and fires no flag trigger (ruling 6). False when the entry is not at that revision. Needs the caller's transaction.
 */
export function markReviewedIn(db: DatabaseSync, id: string, revision: number, by: 'agent' | 'owner', note: string | null): boolean {
  requireTx(db);
  return db.prepare(`UPDATE entries SET reviewed_revision = revision, reviewed_by = ?, reviewed_at = ?, review_note = ?
    WHERE id = ? AND revision = ?`).run(by, nowIso(), note, id, revision).changes > 0;
}
