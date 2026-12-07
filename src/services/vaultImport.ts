import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import * as z from 'zod/v4';
import { latestMigration } from '../db/migrate.ts';
import { normPath } from '../db/paths.ts';
import { refuseLink } from '../install/files.ts';
import { ensureProject, findProject, findRetired, type ProjectLocation, RETIRED, startDir } from '../project/discover.ts';
import { knownProjects } from '../project/known.ts';
import { writeAudit } from '../repo/audit.ts';
import { flagForReviewIn, getEntry, listRevisions } from '../repo/entries.ts';
import { EkbError, mapSqliteError } from '../repo/errors.ts';
import { withTx } from '../repo/tx.ts';
import { type Ctx, requireProject, withContext } from './context.ts';
import type { Candidate } from './dedup.ts';
import type { ExportDoc } from './export.ts';
import { type CreateInput, createRecordIn, updateRecordIn } from './records.ts';
import { type NoteFields, parseNote, sameEditable, snapshotFields } from './vaultNote.ts';

export type ImportReport = { restored: number; revisions: number; edited: string[]; created: string[]; unchanged: number; problems: string[] };
type Row = Record<string, unknown>;

/** ponytail: the export is read whole, like exportJson writes it; stream it if a project passes ~100 MB. */
const EXPORT_MAX = 100 * 1024 * 1024;
/** A note is display plus a body of at most 20,000 characters; anything far larger is not one of ours. */
const NOTE_MAX = 256 * 1024;
const REVIEW = ['review_required', 'reviewed_revision', 'reviewed_by', 'reviewed_at', 'review_note'];
/** The columns a later snapshot never changes (the update trigger refuses most of them anyway). */
const FIXED = ['rid', 'id', 'ref', 'category', 'created_at', 'created_by'];
const AFTER = ['relationships'] as const;
/**
 * Read from the file but never written: a planted row would pass for genuine history or gate evidence (an owner action,
 * a gate override, a passing run, an agent that consulted EKB).
 */
const SKIPPED = ['approvals', 'audit_events', 'consultation_events', 'workflow_runs'] as const;

const Cell = z.union([z.string(), z.number(), z.null()]);
const Rows = z.array(z.record(z.string(), Cell));
const DocSchema = z.object({
  format: z.literal('ekb-export'),
  version: z.literal(1),
  exported_at: z.string(),
  schema_version: z.number().int().min(1).refine((v) => v <= latestMigration(), 'schema_version is newer than this EKB'),
  meta: z.looseObject({ scope: z.literal('project'), project_id: z.string().max(200), name: z.string().min(1).max(200) }),
  tables: z.object(Object.fromEntries(['components', 'entries', 'revisions', ...AFTER, ...SKIPPED].map((t) => [t, Rows]))),
});
const Snapshot = z.record(z.string(), Cell);

const invalid = (msg: string, hint?: string) => new EkbError('VALIDATION', msg, hint);

/** Spec 9.1: the vault's lossless copy, or null when <dir>/_ekb/export.json is absent. Links are refused, never followed. */
export function readVault(dir: string): ExportDoc | null {
  const file = path.join(dir, '_ekb', 'export.json');
  for (const p of [dir, path.dirname(file), file]) refuseLink(p);
  const st = fs.statSync(file, { throwIfNoEntry: false });
  if (!st) return null;
  if (!st.isFile()) throw invalid(`${file} is not a file`);
  if (st.size > EXPORT_MAX) throw invalid(`${file} is over ${EXPORT_MAX} bytes`);
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw invalid(`${file} is not valid JSON`);
  }
  const r = DocSchema.safeParse(raw);
  if (!r.success) throw invalid(`${file} is not an EKB project export: ${z.prettifyError(r.error)}`);
  return r.data as unknown as ExportDoc;
}

const columnsOf = (db: DatabaseSync, table: string): Set<string> =>
  new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => String(c.name)));

/** Every key must be a column of the table: a name from the file never reaches the SQL unchecked. */
function checked(table: string, row: Row, cols: Set<string>): string[] {
  const keys = Object.keys(row);
  const bad = keys.find((k) => !cols.has(k));
  if (bad !== undefined) throw invalid(`export.json: ${table} has a column EKB does not restore: ${bad}`);
  return keys;
}

function insert(db: DatabaseSync, table: string, row: Row, cols: Set<string>): void {
  const keys = checked(table, row, cols);
  db.prepare(`INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
    .run(...(keys.map((k) => row[k]) as never[]));
}

/**
 * Ruling 18: replays each revision snapshot through the triggers into a database with no entries, in one transaction.
 * Owner question 1: every restored record comes back unreviewed and flagged; no review stamp is ever written.
 * The file's approvals, audit_events, consultation_events and workflow_runs are not restored, since they cannot be told
 * from forged ones; one audit row of EKB's own records the restore and how many were left out. Anything that does not
 * replay to the document's own counts and contents rolls back.
 */
export function restoreExport(db: DatabaseSync, doc: ExportDoc): { entries: number; revisions: number } {
  const t = doc.tables as Record<string, Row[]>;
  return withTx(db, () => {
    db.exec('PRAGMA defer_foreign_keys = ON');
    const count = (table: string): number => Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n);
    if (count('entries') > 0) throw invalid('the database already holds records; an export is restored only into an empty one');
    const ecols = columnsOf(db, 'entries');
    for (const c of REVIEW) ecols.delete(c);

    const comps = columnsOf(db, 'components');
    for (const row of t.components!) insert(db, 'components', row, comps);

    const snaps = new Map<string, Row[]>();
    for (const r of t.revisions!) {
      let s: unknown;
      try { s = JSON.parse(String(r.snapshot)); } catch { s = null; }
      const p = Snapshot.safeParse(s);
      if (!p.success) throw invalid(`export.json: a revision of ${String(r.entry_id)} has no valid snapshot`);
      snaps.set(String(r.entry_id), [...(snaps.get(String(r.entry_id)) ?? []), p.data]);
    }
    for (const e of [...t.entries!].sort((a, b) => Number(a.rid) - Number(b.rid))) {
      const list = (snaps.get(String(e.id)) ?? []).sort((a, b) => Number(a.revision) - Number(b.revision));
      list.forEach((snap, i) => {
        if (snap.id !== e.id || snap.revision !== i + 1) throw invalid(`export.json: revision ${i + 1} of ${String(e.ref)} is missing`);
        if (i === 0) { insert(db, 'entries', snap, ecols); return; }
        const set = checked('entries', snap, ecols).filter((k) => !FIXED.includes(k));
        const r = db.prepare(`UPDATE entries SET ${set.map((k) => `${k} = ?`).join(', ')} WHERE id = ? AND revision = ?`)
          .run(...(set.map((k) => snap[k]) as never[]), String(e.id), i);
        if (r.changes === 0) throw invalid(`export.json: revision ${i + 1} of ${String(e.ref)} does not follow revision ${i}`);
      });
    }
    for (const table of AFTER) {
      const cols = columnsOf(db, table);
      for (const row of t[table]!) insert(db, table, row, cols);
    }

    const got = new Map(db.prepare('SELECT id, revision, status, content_sha FROM entries').all().map((r) => [String(r.id), r]));
    const same = count('entries') === t.entries!.length && count('revisions') === t.revisions!.length
      && count('relationships') === t.relationships!.length
      && t.entries!.every((e) => {
        const g = got.get(String(e.id));
        return g !== undefined && g.revision === e.revision && g.status === e.status && g.content_sha === e.content_sha;
      });
    if (!same) throw invalid('export.json does not replay to the records it lists');
    for (const id of got.keys()) flagForReviewIn(db, id);
    writeAudit(db, { actor: os.userInfo().username, channel: 'migration', action: 'restore', detail: { entries: t.entries!.length,
      revisions: t.revisions!.length, skipped: Object.fromEntries(SKIPPED.map((k) => [k, t[k]!.length])) } });
    return { entries: t.entries!.length, revisions: t.revisions!.length };
  });
}

type NoteReport = Pick<ImportReport, 'edited' | 'created' | 'unchanged' | 'problems'>;

/** One note: unchanged, an edit of its record, or a new record (spec 9.1, rulings 16, 17, 19, 20). */
function importNote(ctx: Ctx, db: DatabaseSync, category: string, name: string, file: string, out: NoteReport): void {
  const st = fs.lstatSync(file);
  if (!st.isFile()) throw invalid('is not a file (links are not followed)');
  if (st.size > NOTE_MAX) throw new EkbError('LIMIT', `is over ${NOTE_MAX} bytes`);
  const note = parseNote(fs.readFileSync(file, 'utf8'));
  if (!note) throw invalid('has neither frontmatter nor a heading');
  const sourceKey = `vault:${category}/${name}`;
  const fields = { title: note.title, summary: note.summary, body: note.body, severity: note.severity, tags: note.tags };
  const hit = (note.ekbId === null ? undefined : db.prepare('SELECT id FROM entries WHERE id = ?').get(note.ekbId))
    ?? db.prepare('SELECT id FROM entries WHERE source_key = ?').get(sourceKey);
  if (hit) {
    const id = String(hit.id);
    // A note without a summary keeps its record's: a hand note's summary was taken from its body when it was created.
    const { summary, ...rest } = fields;
    const same = (s: NoteFields) => sameEditable({ ...fields, summary: summary === '' ? s.summary : summary }, s);
    if (listRevisions(db, id).some((r) => same(snapshotFields(r.snapshot)))) { out.unchanged++; return; }
    const e = getEntry(db, id)!;
    withTx(db, () => {
      updateRecordIn(ctx, { ref: e.ref, expectedRevision: e.revision, patch: summary === '' ? rest : fields,
        reason: 'edited in the vault' });
      flagForReviewIn(db, id);
    });
    out.edited.push(e.ref);
    return;
  }
  const first = note.body.split('\n').find((l) => l.trim() !== '') ?? '';
  const input: CreateInput = { ...fields, category, summary: note.summary !== '' ? note.summary : first.trim().slice(0, 600),
    sourceKey, source: 'vault' };
  const made = withTx(db, () => {
    let r;
    try {
      r = createRecordIn(ctx, input);
    } catch (e) {
      if (!(e instanceof EkbError && e.code === 'DUPLICATE_CANDIDATES')) throw e;
      const { candidates } = e.details as { candidates: Candidate[] };
      r = createRecordIn(ctx, { ...input, acknowledgeCandidates: candidates.map((c) => ({
        ref: c.scope === 'global' ? `global:${c.ref}` : c.ref, reason: 'added by hand in the vault' })) });
    }
    flagForReviewIn(db, r.id);
    return r;
  });
  out.created.push(made.ref);
}

/**
 * Spec 9.1: reads <dir>/<category>/*.md for every category, each note in its own transaction. A note that cannot be
 * imported is reported and the next is read. One import audit row when anything was written.
 */
export function importNotes(ctx: Ctx, dir: string): NoteReport {
  const db = requireProject(ctx).db;
  const root = path.resolve(dir);
  const out: NoteReport = { edited: [], created: [], unchanged: 0, problems: [] };
  const problem = (p: string, e: unknown) => {
    const err = mapSqliteError(e);
    out.problems.push(`${p}: ${err.code}: ${err.message}`);
  };
  for (const { id } of db.prepare('SELECT id FROM categories ORDER BY id').all()) {
    const category = String(id);
    const folder = path.join(root, category);
    const st = fs.lstatSync(folder, { throwIfNoEntry: false });
    if (!st) continue;
    if (!st.isDirectory()) { problem(folder, invalid('is not a folder (links are not followed)')); continue; }
    for (const name of fs.readdirSync(folder).sort()) {
      if (!name.endsWith('.md') || name === '_index.md') continue;
      const file = path.join(folder, name);
      try { importNote(ctx, db, category, name, file, out); } catch (e) { problem(file, e); }
    }
  }
  if (out.edited.length || out.created.length) {
    withTx(db, () => writeAudit(db, { actor: ctx.actor, channel: ctx.channel, action: 'import',
      detail: { dir: root, edited: out.edited, created: out.created } }));
  }
  return out;
}

const markerId = (file: string): unknown => {
  try { return (JSON.parse(fs.readFileSync(file, 'utf8')) as Row | null)?.id; } catch { return null; }
};

/** One brain: a vault does not start a second project with the id of one that is still in use in another folder. */
function assertIdFree(id: string, root: string): void {
  for (const p of knownProjects()) {
    if (p.id !== id || normPath(p.root) === normPath(root)) continue;
    if (['project.json', RETIRED].some((f) => markerId(path.join(p.root, '.ekb', f)) === id)) {
      throw invalid(`this vault belongs to project ${id}, which is still at ${p.root}`,
        'Use that project, or run ekb uninstall --project there first.');
    }
  }
}

/**
 * ekb init with the vault (spec 9.1, ruling 18): a folder with no project is created from _ekb/export.json, keeping the
 * exported id; then, in every state, the notes are read back on the migration channel (ruling 20).
 */
export function initWithVault(cwd: string, opts: { name?: string; db?: 'local' | 'profile'; force?: boolean; vault?: string }):
  { loc: ProjectLocation; state: 'created' | 'reactivated' | 'existing'; import: ImportReport | null } {
  const found = findProject(cwd) ?? findRetired(cwd);
  const root = found?.root ?? startDir(cwd);
  const dir = opts.vault !== undefined ? path.resolve(cwd, opts.vault) : path.join(root, 'docs', 'kb');
  const doc = readVault(dir);
  const base = { name: opts.name, db: opts.db, force: opts.force };
  let restored = { entries: 0, revisions: 0 };
  let made;
  if (doc && !found) {
    const id = String(doc.meta.project_id);
    assertIdFree(id, root);
    made = ensureProject(cwd, { ...base, id, name: opts.name ?? String(doc.meta.name), seed: (db) => {
      // A database that already holds entries is never given the export, nor attached to this folder.
      if (Number(db.prepare('SELECT count(*) AS n FROM entries').get()!.n) > 0) {
        throw invalid(`the database ${String(db.location())} already holds records; the vault is not restored into it`,
          'Move that database away, or run ekb init in the folder it belongs to.');
      }
      restored = restoreExport(db, doc);
    } });
  } else {
    made = ensureProject(cwd, base);
  }
  if (!doc) return { ...made, import: null };
  const notes = withContext(made.loc.root, 'migration', (ctx) => importNotes(ctx, dir));
  return { ...made, import: { restored: restored.entries, revisions: restored.revisions, ...notes } };
}
