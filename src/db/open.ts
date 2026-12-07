import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { contentSha } from './contentSha.ts';
import { EkbError, mapSqliteError } from '../repo/errors.ts';
import { sleep, withTx } from '../repo/tx.ts';
import type { ProjectLocation } from '../project/discover.ts';
import { preMigrationBackup } from './backup.ts';
import { migrate, pendingMigrations } from './migrate.ts';
import { assertSafeDbPath, backupDir, globalDbPath } from './paths.ts';
import { nowIso } from './time.ts';

/** Switches a connection to WAL. A brand-new file contended by other first openers can report BUSY or LOCKED. */
function ensureWal(db: DatabaseSync): void {
  for (let attempt = 1; ; attempt++) {
    try {
      if (db.prepare('PRAGMA journal_mode').get()!.journal_mode !== 'wal') db.exec('PRAGMA journal_mode=WAL');
      return;
    } catch (e) {
      const err = mapSqliteError(e);
      if (err.code !== 'BUSY' || attempt >= 10) throw err;
      sleep(50 + Math.random() * 100);
    }
  }
}

export function openDb(file: string, opts: { allowSynced?: boolean } = {}): DatabaseSync {
  assertSafeDbPath(file, opts);
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const db = new DatabaseSync(file, { timeout: 1000 });
  try {
    ensureWal(db);
    // recursive_triggers makes a REPLACE conflict delete fire trg_entries_no_delete.
    db.exec('PRAGMA foreign_keys=ON; PRAGMA synchronous=NORMAL; PRAGMA recursive_triggers=ON;');
    db.enableDefensive(true);
    db.function('ekb_content_sha', { deterministic: true, varargs: true }, (...args) => contentSha(args));
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}

function openScoped(file: string, scope: 'project' | 'global', projectId: string, name: string, backups: string,
  allowSynced = false): DatabaseSync {
  const db = openDb(file, { allowSynced });
  try {
    const insertMeta = () => db.prepare('INSERT OR IGNORE INTO meta (id, scope, project_id, name, created_at) VALUES (1, ?, ?, ?, ?)')
      .run(scope, projectId, name, nowIso());
    // A new database is created - every migration and its meta row - in one transaction, re-checked under the
    // write lock. Committed step by step, another opener could see a schema without its meta row, take it for an
    // existing database and fail its pre-migration backup. No table exists before migration 001, so there is no data.
    if (pendingMigrations(db).current === 0) {
      withTx(db, () => {
        if (pendingMigrations(db).current > 0) return;
        migrate(db);
        insertMeta();
      });
    }
    // Spec 9.1, 13: an existing database is backed up before it is migrated; a new one has nothing to keep.
    const { current, pending } = pendingMigrations(db);
    if (current > 0 && pending.length > 0) preMigrationBackup(db, backups, projectId, current);
    migrate(db);
    // OR IGNORE: two first-time openers can race; the loser re-reads and validates the winner's row.
    insertMeta();
    const row = db.prepare('SELECT scope, project_id FROM meta WHERE id = 1').get()!;
    if (row.scope !== scope || row.project_id !== projectId) {
      throw new EkbError('PROJECT_MISMATCH', `Database ${file} belongs to ${String(row.project_id)}, not ${projectId}`,
        'The database file was copied or swapped; restore the right one.');
    }
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}

export function openProjectDb(loc: ProjectLocation): DatabaseSync {
  return openScoped(loc.dbPath, 'project', loc.marker.id, loc.marker.name, backupDir(loc),
    loc.marker.allow_synced === true);
}

export function openGlobalDb(): DatabaseSync {
  return openScoped(globalDbPath(), 'global', 'global', 'Global', backupDir('global'));
}
