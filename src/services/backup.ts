import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { hashFile, lastBackup, onlineBackup, pruneBackups, stamp, verifyBackup, type VerifyReport } from '../db/backup.ts';
import { latestMigration, schemaVersion } from '../db/migrate.ts';
import { backupDir, globalDbPath } from '../db/paths.ts';
import { findProject } from '../project/discover.ts';
import { writeAudit } from '../repo/audit.ts';
import { EkbError } from '../repo/errors.ts';
import type { Channel } from '../repo/types.ts';
import { dbFor, readMachineConfig, withContext } from './context.ts';
import { ftsQuery } from './fts.ts';
import type { Scope } from './refs.ts';

export type Target = { scope: Scope; id: string; dbPath: string; backupDir: string };
export type BackupResult = { file: string; sha256: string; bytes: number; copied_to: string | null; pruned: string[] };

/** The live database of a scope and its backup folder; the database may be missing (a restore target). */
export function locateTarget(cwd: string, scope: Scope): Target {
  if (scope === 'global') {
    if (!readMachineConfig().global.enabled) throw new EkbError('GLOBAL_DISABLED', 'The global knowledge base is disabled', 'run ekb setup --global on');
    return { scope, id: 'global', dbPath: globalDbPath(), backupDir: backupDir('global') };
  }
  const loc = findProject(cwd);
  if (!loc) throw new EkbError('PROJECT_NOT_INITIALIZED', `No EKB project at or above ${cwd}`, 'run ekb init');
  return { scope, id: loc.marker.id, dbPath: loc.dbPath, backupDir: backupDir(loc) };
}

/** The database a backup reads and the folder it goes to (spec 13). */
export function resolveTarget(cwd: string, scope: Scope): Target {
  const t = locateTarget(cwd, scope);
  if (!fs.existsSync(t.dbPath)) throw new EkbError('DB_UNAVAILABLE', `database is missing: ${t.dbPath}`, `backups: ${t.backupDir}`);
  return t;
}

/**
 * Spec 13 on demand: an online backup into o.to or the default folder, retention on the default folder only,
 * a second verified copy under backup.copyTo (D9), then one audit row.
 * T8a: the row records the copy's outcome and is written even when the copy fails, so a good primary is never hidden.
 */
export async function backupNow(cwd: string, o: { scope?: Scope; to?: string; at?: Date; channel?: Channel } = {}): Promise<BackupResult> {
  const scope = o.scope ?? 'project';
  const t = resolveTarget(cwd, scope);
  const copyTo = readMachineConfig().backup.copyTo;
  const b = await onlineBackup(t.dbPath, o.to ?? t.backupDir, t.id, o.at);
  const pruned = pruneBackups(t.backupDir, t.id, undefined, b.file);
  let copied_to: string | null = null;
  let copyError: EkbError | null = null;
  if (copyTo) {
    const dest = path.join(copyTo, t.id, path.basename(b.file));
    try {
      copyBackup(b.file, b.sha256, dest);
      copied_to = dest;
      pruned.push(...pruneBackups(path.dirname(dest), t.id, undefined, dest));
    } catch (e) {
      copyError = e instanceof EkbError ? e : new EkbError('BACKUP_FAILED', String(e));
    }
  }
  const detail = { file: b.file, sha256: b.sha256, copied_to, ...(copyError ? { copy_error: copyError.message } : {}) };
  withContext(cwd, o.channel ?? 'cli', (ctx) => {
    writeAudit(dbFor(ctx, scope), { actor: ctx.actor, channel: ctx.channel, action: 'backup', detail });
  }, { globalOnly: scope === 'global' });
  if (copyError) throw copyError;
  return { ...b, copied_to, pruned };
}

/**
 * Spec 13: a backup of the project and then the global database when the newest one is a day old or missing.
 * A scope that is disabled or has no database is skipped; one scope's failure does not stop the other.
 */
export async function dailyBackup(cwd: string, now = new Date()): Promise<{ written: string[]; problems: string[] }> {
  const written: string[] = [];
  const problems: string[] = [];
  for (const scope of ['project', 'global'] as const) {
    try {
      const t = locateTarget(cwd, scope);
      if (!fs.existsSync(t.dbPath)) continue;
      // Final review I3: only a backup with its sidecar counts, and one stamped in the future is stale.
      const last = lastBackup(t.backupDir, t.id, true);
      const age = last ? now.getTime() - Date.parse(last.at) : -1;
      if (age >= 0 && age < 24 * 3_600_000) continue;
      written.push((await backupNow(cwd, { scope, at: now, channel: 'hook' })).file);
    } catch (e) {
      // Final review M3: only a disabled global database is skipped; one that failed to open is a problem.
      if (scope === 'global' && e instanceof EkbError && e.code === 'GLOBAL_DISABLED' && globalOff()) continue;
      problems.push(errText(e));
    }
  }
  return { written, problems };
}

const globalOff = (): boolean => {
  try { return !readMachineConfig().global.enabled; } catch { return false; }
};

/** Copies a backup and its sidecar through .partial names, verifies, then renames; any failure leaves nothing behind. */
function copyBackup(primary: string, sha256: string, dest: string): void {
  const parts = [`${dest}.partial`, `${dest}.sha256.partial`] as const;
  let renamed = false;
  try {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(primary, parts[0]);
    fs.copyFileSync(`${primary}.sha256`, parts[1]);
    // The partial has no sidecar of its own, so its hash is compared here.
    const v = verifyBackup(parts[0]);
    if (!v.ok) throw new Error(`the copy failed verification: ${v.problems.join('; ')}`);
    if (v.sha256 !== sha256) throw new Error('the copy failed verification: sha256 mismatch');
    fs.renameSync(parts[0], dest);
    renamed = true;
    fs.renameSync(parts[1], `${dest}.sha256`);
  } catch (e) {
    for (const f of parts) fs.rmSync(f, { force: true });
    if (renamed) fs.rmSync(dest, { force: true });
    throw new EkbError('BACKUP_FAILED',
      `the primary backup at ${primary} succeeded; the copy to ${path.dirname(dest)} failed: ${e instanceof Error ? e.message : String(e)}`,
      'the primary backup is good and recorded; check the backup.copyTo folder', { primary });
  }
}

export type RestoreReport = {
  file: string; ok: boolean; problems: string[]; integrity: string;
  meta: { scope: string; project_id: string; name: string } | null; schema_version: number | null;
  counts: VerifyReport['counts'];
  /** Refs whose revisions are not exactly 1..entries.revision, or whose latest snapshot sha differs. */
  revision_gaps: string[];
  /** PRAGMA foreign_key_check rows. */
  orphan_links: number;
  fts: { rebuilt: boolean; integrity: string; probes: number; misses: string[] };
};

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Spec 9.2, 13: copies a verified backup to a new path through a .partial name and verifies the copy there (ruling 7:
 * always). Never writes over a file, so never in place; a copy that fails verification is removed (BACKUP_INVALID).
 */
export function restoreBackup(file: string, to: string): RestoreReport {
  // A stale -wal or -shm would be replayed into the restored file on its next open (I6).
  for (const f of [to, `${to}-wal`, `${to}-shm`]) {
    if (fs.existsSync(f)) {
      throw new EkbError('VALIDATION', `${f} already exists; restore never writes over a file`,
        'restore to a new path, or replace the live database with --replace-live');
    }
  }
  const v = verifyBackup(file);
  if (!v.ok) throw new EkbError('BACKUP_INVALID', `${file} is not a valid backup: ${v.problems.join('; ')}`);
  const partial = `${to}.partial`;
  try {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(file, partial);
    // verifyRestored closes its connection before returning, so the rename below meets no open handle.
    const r = verifyRestored(partial);
    if (!r.ok) throw new EkbError('BACKUP_INVALID', `the restored copy failed verification: ${r.problems.join('; ')}`);
    fs.renameSync(partial, to);
    return { ...r, file: to };
  } catch (e) {
    fs.rmSync(partial, { force: true });
    if (e instanceof EkbError) throw e;
    throw new EkbError('BACKUP_FAILED', `restore of ${file} to ${to} failed: ${errText(e)}`);
  }
}

// One row per entry whose revisions are not exactly 1..revision, or whose latest snapshot is not the entry's content.
const GAPS_SQL = `SELECT e.ref FROM entries e
  LEFT JOIN (SELECT entry_id, count(*) AS n, min(revision) AS lo, max(revision) AS hi FROM revisions GROUP BY entry_id) g
    ON g.entry_id = e.id
  WHERE g.n IS NOT e.revision OR g.lo IS NOT 1 OR g.hi IS NOT e.revision
    OR (SELECT json_extract(snapshot, '$.content_sha') FROM revisions WHERE entry_id = e.id AND revision = e.revision)
       IS NOT e.content_sha
  ORDER BY e.ref`;

/**
 * Spec 13 restore verification, on a restored copy (it rebuilds the search index, so never on a backup or the live file):
 * integrity, one meta row, a schema this EKB knows, counts, revision continuity, foreign keys, then an FTS rebuild,
 * its integrity-check and one search probe for each of the 20 most recently updated entries.
 */
export function verifyRestored(file: string): RestoreReport {
  const r: RestoreReport = { file, ok: false, problems: [], integrity: '', meta: null, schema_version: null, counts: null,
    revision_gaps: [], orphan_links: 0, fts: { rebuilt: false, integrity: '', probes: 0, misses: [] } };
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(file);
    // A single self-contained file: nothing is left in a -wal beside it when it is renamed.
    db.exec('PRAGMA journal_mode=DELETE');
    r.integrity = db.prepare('PRAGMA integrity_check').all().map((x) => String(x.integrity_check)).join('; ');
    if (r.integrity !== 'ok') {
      r.problems.push(`integrity_check: ${r.integrity}`);
      return r;
    }
    const metas = db.prepare('SELECT scope, project_id, name FROM meta').all();
    if (metas.length === 1) r.meta = { scope: String(metas[0]!.scope), project_id: String(metas[0]!.project_id), name: String(metas[0]!.name) };
    else r.problems.push(`expected one meta row, found ${metas.length}`);
    r.schema_version = schemaVersion(db);
    const newest = latestMigration();
    if (r.schema_version > newest) r.problems.push(`backup is from a newer EKB: schema ${r.schema_version}, this EKB knows ${newest}`);
    const n = (t: string) => Number(db!.prepare(`SELECT count(*) AS n FROM ${t}`).get()!.n);
    r.counts = { entries: n('entries'), revisions: n('revisions'), relationships: n('relationships'),
      approvals: n('approvals'), audit_events: n('audit_events') };
    r.revision_gaps = db.prepare(GAPS_SQL).all().map((x) => String(x.ref));
    if (r.revision_gaps.length) r.problems.push(`revision gaps: ${r.revision_gaps.join(', ')}`);
    r.orphan_links = db.prepare('PRAGMA foreign_key_check').all().length;
    if (r.orphan_links) r.problems.push(`foreign_key_check: ${r.orphan_links} rows point at nothing`);
    db.exec("INSERT INTO entries_fts(entries_fts) VALUES('rebuild')");
    r.fts.rebuilt = true;
    try {
      db.exec("INSERT INTO entries_fts(entries_fts) VALUES('integrity-check')");
      r.fts.integrity = 'ok';
    } catch (e) {
      r.fts.integrity = errText(e);
      r.problems.push(`search index integrity-check: ${r.fts.integrity}`);
    }
    const hit = db.prepare('SELECT 1 FROM entries_fts WHERE entries_fts MATCH ? AND rowid = ?');
    for (const e of db.prepare('SELECT rid, ref FROM entries ORDER BY updated_at DESC, rid DESC LIMIT 20').all()) {
      r.fts.probes++;
      const q = ftsQuery(String(e.ref));
      if (!q || !hit.get(q, e.rid as number)) r.fts.misses.push(String(e.ref));
    }
    if (r.fts.misses.length) r.problems.push(`search misses: ${r.fts.misses.join(', ')}`);
  } catch (e) {
    r.problems.push(`unreadable: ${errText(e)}`);
  } finally {
    db?.close();
  }
  r.ok = r.problems.length === 0;
  return r;
}

const BUSY_HINT = 'close the Claude Code sessions using this project and retry';

/** renameSync; a rename the operating system refuses (a file still open elsewhere, on Windows) is BUSY. */
function move(from: string, to: string): void {
  try {
    fs.renameSync(from, to);
  } catch (e) {
    const c = (e as NodeJS.ErrnoException).code;
    if (c === 'EBUSY' || c === 'EPERM' || c === 'EACCES') throw new EkbError('BUSY', `cannot move ${from}: it is in use (${c})`, BUSY_HINT);
    throw e;
  }
}

/**
 * Spec 9.2, ruling 7: restores beside the live database as <live>.restoring and verifies it, checks it is this
 * target's backup, moves the live file and its -wal and -shm aside as <live>.replaced-<stamp> (never deleted, except by
 * uninstall --project --delete-data, which lists them; the computer's uninstall keeps them), moves
 * the restored file into place, opens it the normal way (migrating an older backup) and audits. Any failure undoes the
 * moves already made and removes the .restoring file. No connection is open while a file is moved.
 */
export function replaceLive(cwd: string, file: string, scope: Scope = 'project'):
  { live: string; replaced_file: string | null; report: RestoreReport } {
  const t = locateTarget(cwd, scope);
  const live = t.dbPath;
  const restoring = `${live}.restoring`;
  // Left by an interrupted restore; it is only ever a copy.
  fs.rmSync(restoring, { force: true });
  const moved: [from: string, to: string][] = [];
  try {
    const report = restoreBackup(file, restoring);
    if (report.meta!.scope !== t.scope || report.meta!.project_id !== t.id) {
      throw new EkbError('PROJECT_MISMATCH', `${file} is a backup of ${report.meta!.project_id}, not ${t.id}`,
        'restore a backup of this project');
    }
    const sha256 = hashFile(file);
    const aside = `${live}.replaced-${stamp(new Date())}`;
    const replaced_file = fs.existsSync(live) ? aside : null;
    // A -wal or -shm without its database would be read into the restored one, so they move aside too.
    for (const sfx of ['', '-wal', '-shm']) {
      if (fs.existsSync(live + sfx)) { move(live + sfx, aside + sfx); moved.push([live + sfx, aside + sfx]); }
    }
    move(restoring, live);
    moved.push([restoring, live]);
    withContext(cwd, 'cli', (ctx) => {
      writeAudit(dbFor(ctx, scope), { actor: ctx.actor, channel: ctx.channel, action: 'restore', detail: { file, sha256, replaced_file } });
    }, { globalOnly: scope === 'global' });
    return { live, replaced_file, report: { ...report, file: live } };
  } catch (e) {
    // Reverse order: the restored file leaves the live path first, then the replaced files come back.
    // A failed undo stops here, so nothing is moved over a file; the replaced database stays beside the live path,
    // and the error says where (M6).
    let err = e;
    try {
      for (const [from, to] of moved.reverse()) {
        if (to === live) for (const sfx of ['-wal', '-shm']) fs.rmSync(live + sfx, { force: true });
        fs.renameSync(to, from);
      }
    } catch (undo) {
      const aside = moved.find(([from]) => from === live)?.[1];
      if (aside !== undefined) {
        const x = e instanceof EkbError ? e : new EkbError('BACKUP_FAILED', errText(e));
        err = new EkbError(x.code, `${x.message}; the undo failed (${errText(undo)}): the replaced database is at ${aside}`,
          x.hint, x.details);
      }
    }
    fs.rmSync(restoring, { force: true });
    throw err;
  }
}
