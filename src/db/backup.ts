import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { EkbError } from '../repo/errors.ts';

export type VerifyReport = {
  file: string; ok: boolean; problems: string[]; warnings: string[];
  sha256: string; sidecar: 'match' | 'mismatch' | 'missing'; integrity: string | null;
  meta: { scope: string; project_id: string; name: string } | null; schema_version: number | null;
  counts: { entries: number; revisions: number; relationships: number; approvals: number; audit_events: number } | null;
};

const KEEP = 14;
const STAMP = String.raw`\d{8}T\d{9}Z`;
// Ids are [a-z0-9-] (readMarker) or 'global', so they need no escaping.
const plainRe = (id: string) => new RegExp(`^${id}-(${STAMP})\\.db$`);
const anyRe = (id: string) => new RegExp(`^${id}-(?:premigrate-v\\d+-)?(${STAMP})(?:-\\d+)?\\.db$`);

export const stamp = (at: Date): string => at.toISOString().replace(/[-:.]/g, '');

/** <id>-<yyyymmdd>T<hhmmssmmm>Z.db, or <id>-premigrate-v<from>-<stamp>-<pid>.db before a migration. */
export function backupName(id: string, at: Date, premigrateFrom?: number): string {
  return premigrateFrom === undefined ? `${id}-${stamp(at)}.db` : `${id}-premigrate-v${premigrateFrom}-${stamp(at)}-${process.pid}.db`;
}

export const hashFile = (file: string): string => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function writeSidecar(file: string): string {
  const sha256 = hashFile(file);
  fs.writeFileSync(`${file}.sha256`, `${sha256}  ${path.basename(file)}\n`);
  return sha256;
}

/**
 * Spec 13: backup() from its own read-only connection into <file>.partial, which is switched out of WAL (one
 * self-contained file, safe to sync) and integrity-checked before it is renamed, hashed and given its sidecar.
 */
export async function onlineBackup(dbPath: string, destDir: string, id: string, at = new Date()):
  Promise<{ file: string; sha256: string; bytes: number }> {
  fs.mkdirSync(destDir, { recursive: true });
  const file = path.join(destDir, backupName(id, at));
  const partial = `${file}.partial`;
  fs.rmSync(partial, { force: true });
  let renamed = false;
  try {
    const src = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
    // One step copies every page inside one read transaction, so concurrent writers cannot force a restart.
    try { await backup(src, partial, { rate: 0x7fffffff }); } finally { src.close(); }
    const copy = new DatabaseSync(partial);
    let check: string;
    try {
      copy.exec('PRAGMA journal_mode=DELETE');
      check = integrity(copy);
    } finally { copy.close(); }
    if (check !== 'ok') throw new EkbError('BACKUP_FAILED', `the backup copy failed integrity_check: ${check}`);
    fs.renameSync(partial, file);
    renamed = true;
    // T8b: a backup without its sidecar is not a backup; retention would never delete it.
    return { file, sha256: writeSidecar(file), bytes: fs.statSync(file).size };
  } catch (e) {
    fs.rmSync(partial, { force: true });
    if (renamed) fs.rmSync(file, { force: true });
    if (e instanceof EkbError) throw e;
    throw new EkbError('BACKUP_FAILED', `backup of ${dbPath} failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** Ruling 6: the open path is synchronous, so a pre-migration backup is VACUUM INTO with the path bound. */
export function preMigrationBackup(db: DatabaseSync, destDir: string, id: string, fromVersion: number): string {
  const file = path.join(destDir, backupName(id, new Date(), fromVersion));
  let problem: string;
  try {
    fs.mkdirSync(destDir, { recursive: true });
    db.prepare('VACUUM INTO ?').run(file);
    writeSidecar(file);
    const report = verifyBackup(file);
    if (report.ok) return file;
    problem = `is invalid: ${report.problems.join('; ')}`;
  } catch (e) {
    problem = `failed: ${e instanceof Error ? e.message : String(e)}`;
  }
  // Retention keeps every pre-migration file, so a bad one is removed now.
  fs.rmSync(file, { force: true });
  fs.rmSync(`${file}.sha256`, { force: true });
  throw new EkbError('MIGRATION_BACKUP_FAILED', `pre-migration backup ${file} ${problem}`, 'nothing was migrated; check the backup folder');
}

function integrity(db: DatabaseSync): string {
  return db.prepare('PRAGMA integrity_check').all().map((r) => String(r.integrity_check)).join('; ');
}

/** Checks a backup file without changing it: sidecar hash, integrity, meta row, schema version and row counts. */
export function verifyBackup(file: string): VerifyReport {
  if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) throw new EkbError('VALIDATION', `no such backup file: ${file}`);
  const r: VerifyReport = {
    file, ok: false, problems: [], warnings: [], sha256: hashFile(file), sidecar: 'missing', integrity: null,
    meta: null, schema_version: null, counts: null,
  };
  const side = `${file}.sha256`;
  if (fs.existsSync(side)) {
    r.sidecar = fs.readFileSync(side, 'utf8').slice(0, 64).toLowerCase() === r.sha256 ? 'match' : 'mismatch';
    if (r.sidecar === 'mismatch') r.problems.push('sha256 mismatch');
  } else r.warnings.push(`no sha256 sidecar: ${side}`);

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    r.integrity = integrity(db);
  } catch {
    r.problems.push('not a database');
    db?.close();
    return r;
  }
  try {
    if (r.integrity !== 'ok') r.problems.push(`integrity_check: ${r.integrity}`);
    try {
      const m = db.prepare('SELECT scope, project_id, name FROM meta WHERE id = 1').get();
      if (m) r.meta = { scope: String(m.scope), project_id: String(m.project_id), name: String(m.name) };
    } catch { /* no meta table: reported below */ }
    if (!r.meta) r.problems.push('no meta row');
    try {
      r.schema_version = Number(db.prepare('SELECT max(version) AS v FROM schema_migrations').get()!.v ?? 0);
      const n = (t: string) => Number(db!.prepare(`SELECT count(*) AS n FROM ${t}`).get()!.n);
      r.counts = { entries: n('entries'), revisions: n('revisions'), relationships: n('relationships'),
        approvals: n('approvals'), audit_events: n('audit_events') };
    } catch (e) { r.problems.push(`unreadable schema: ${e instanceof Error ? e.message : String(e)}`); }
  } finally { db.close(); }
  r.ok = r.problems.length === 0;
  return r;
}

/**
 * Spec 13 retention: keeps the newest `keep` plain backups of id and every pre-migration backup; returns what it deleted.
 * T8b: only backups with a sidecar count or are deleted, and `written` (the backup just made) never is.
 */
export function pruneBackups(dir: string, id: string, keep = KEEP, written?: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const re = plainRe(id);
  const old = fs.readdirSync(dir).filter((f) => re.test(f) && fs.existsSync(path.join(dir, `${f}.sha256`))).sort().reverse()
    .slice(keep).map((f) => path.join(dir, f)).filter((f) => f !== written);
  for (const f of old) {
    fs.rmSync(f, { force: true });
    fs.rmSync(`${f}.sha256`, { force: true });
  }
  return old;
}

/** The newest backup of id in dir (plain or pre-migration), by the time in its name; `sidecar`: only one with its .sha256. */
export function lastBackup(dir: string, id: string, sidecar = false): { file: string; at: string } | null {
  if (!fs.existsSync(dir)) return null;
  const re = anyRe(id);
  let best: { file: string; s: string } | null = null;
  for (const f of fs.readdirSync(dir)) {
    const s = re.exec(f)?.[1];
    if (s && (!best || s > best.s) && (!sidecar || fs.existsSync(path.join(dir, `${f}.sha256`)))) best = { file: path.join(dir, f), s };
  }
  if (!best) return null;
  const s = best.s;
  const at = `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}.${s.slice(15, 18)}Z`;
  return { file: best.file, at };
}
