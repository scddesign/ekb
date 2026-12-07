import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { EkbError } from '../repo/errors.ts';
import { nowIso } from './time.ts';

export const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations', import.meta.url));

// Line endings are normalised so a CRLF checkout hashes the same as LF.
const sha = (s: string) => createHash('sha256').update(s.replaceAll('\r\n', '\n')).digest('hex');

/** The migration files in dir by version. */
function readMigrations(dir: string): Map<number, { name: string; sql: string }> {
  let names: string[];
  try {
    names = fs.readdirSync(dir).sort();
  } catch (e) {
    throw new EkbError('MIGRATION_MISSING', `Cannot read migrations directory ${dir}: ${(e as Error).message}`);
  }
  const files = new Map<number, { name: string; sql: string }>();
  for (const name of names) {
    const m = /^(\d{3})_.+\.sql$/.exec(name);
    if (!m) continue;
    const dup = files.get(Number(m[1]));
    if (dup) throw new EkbError('MIGRATION_DUPLICATE', `Migrations ${dup.name} and ${name} share version ${m[1]}`);
    files.set(Number(m[1]), { name, sql: fs.readFileSync(path.join(dir, name), 'utf8') });
  }

  return files;
}

/**
 * Each migration commits in its own BEGIN IMMEDIATE. Inside a caller's transaction they all commit, or roll back,
 * with it; that transaction must be BEGIN IMMEDIATE (withTx), so the raced re-check below runs under the write lock.
 */
export function migrate(db: DatabaseSync, dir: string = MIGRATIONS_DIR): { applied: number[] } {
  const own = !db.isTransaction;
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at TEXT NOT NULL)`);

  const files = readMigrations(dir);

  const done = new Map<number, { name: string; checksum: string }>();
  for (const r of db.prepare('SELECT version, name, checksum FROM schema_migrations').all()) {
    done.set(Number(r.version), { name: String(r.name), checksum: String(r.checksum) });
  }
  for (const [version, rec] of done) {
    const f = files.get(version);
    if (!f) throw new EkbError('MIGRATION_CHECKSUM', `Applied migration ${version} (${rec.name}) is missing from ${dir}`);
    if (sha(f.sql) !== rec.checksum) {
      throw new EkbError('MIGRATION_CHECKSUM', `Migration ${f.name} changed after it was applied`,
        'Add a new migration instead of editing an applied one.');
    }
  }

  const applied: number[] = [];
  const insert = db.prepare('INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)');
  for (const version of [...files.keys()].sort((a, b) => a - b)) {
    if (done.has(version)) continue;
    const f = files.get(version)!;
    if (own) db.exec('BEGIN IMMEDIATE');
    try {
      // Another process may have applied it while this one waited for the write lock.
      const raced = db.prepare('SELECT checksum FROM schema_migrations WHERE version = ?').get(version);
      if (raced && raced.checksum !== sha(f.sql)) {
        throw new EkbError('MIGRATION_CHECKSUM', `Migration ${f.name} was applied with a different checksum`);
      }
      if (!raced) {
        db.exec(f.sql);
        insert.run(version, f.name, sha(f.sql), nowIso());
        applied.push(version);
      }
      if (own) db.exec('COMMIT');
    } catch (e) {
      if (own) db.exec('ROLLBACK');
      throw e;
    }
  }
  return { applied };
}

/** The newest migration version in dir. */
export function latestMigration(dir: string = MIGRATIONS_DIR): number {
  return Math.max(0, ...readMigrations(dir).keys());
}

/** The highest applied migration version; 0 when none. */
export function schemaVersion(db: DatabaseSync): number {
  return Number(db.prepare('SELECT max(version) AS v FROM schema_migrations').get()?.v ?? 0);
}

/** Where db stands against dir: its applied version (0 for a new database) and the versions not yet applied. */
export function pendingMigrations(db: DatabaseSync, dir: string = MIGRATIONS_DIR): { current: number; pending: number[] } {
  const known = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  const done = new Set(known ? db.prepare('SELECT version FROM schema_migrations').all().map((r) => Number(r.version)) : []);
  return {
    current: known ? schemaVersion(db) : 0,
    pending: [...readMigrations(dir).keys()].filter((v) => !done.has(v)).sort((a, b) => a - b),
  };
}
