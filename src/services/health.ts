import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { VERSION } from '../version.ts';
import { lastBackup } from '../db/backup.ts';
import { migrate, schemaVersion } from '../db/migrate.ts';
import { openGlobalDb, openProjectDb } from '../db/open.ts';
import { backupDir, globalDbPath, isSyncedPath, profileDir } from '../db/paths.ts';
import { entryPoint, hookStates, missingHookEntries, SKILLS, skillState } from '../install/claude.ts';
import { strictMode } from '../install/strict.ts';
import { findProject, type ProjectLocation } from '../project/discover.ts';
import { readMachineConfig } from './context.ts';
import { EXT_SCHEMA_NAMES } from './extSchemas.ts';
import { nextStatuses } from './read.ts';
import { updateNotice } from './update.ts';

export const TOOL_NAMES = ['ekb_context', 'ekb_search', 'ekb_get', 'ekb_list', 'ekb_preconditions', 'ekb_check', 'ekb_create',
  'ekb_update', 'ekb_link', 'ekb_record_verification', 'ekb_archive', 'ekb_record_run', 'ekb_health', 'ekb_review', 'ekb_gate_override'] as const;

export type Category = { id: string; statuses: string[]; moves: Record<string, string[]>; ext_schema: string };
export type HealthReport = {
  version: string;
  data_dir: string;
  project: { id: string; name: string; root: string; db_path: string; db_location: 'local' | 'profile' } | null;
  global: { enabled: boolean; db_path: string };
  db: { path: string; ok: boolean; wal: boolean; integrity_quick: string | null; schema_version: number | null };
  capabilities: {
    contract: 1; categories: Category[]; repo_copy: false; tools: string[]; review: 'flag'; receipts: boolean; strict: boolean;
    idempotency: 'source_key';
  };
  counts: Record<string, number> | null;
  last_backup: { file: string; at: string } | null;
  warnings: string[];
};

export { VERSION };

let categories: Category[] | null = null;
/** Categories and their statuses from the seeded schema; the same in every database, so read once from memory. */
function seededCategories(): Category[] {
  if (categories) return categories;
  const db = new DatabaseSync(':memory:');
  try {
    migrate(db);
    const rows = db.prepare(`SELECT c.id, c.initial_status AS s FROM categories c
        UNION SELECT category, from_status FROM lifecycle_transitions
        UNION SELECT category, to_status FROM lifecycle_transitions ORDER BY 1, 2`).all() as { id: string; s: string }[];
    const by = new Map<string, string[]>();
    for (const r of rows) by.set(r.id, [...(by.get(r.id) ?? []), r.s]);
    // moves: from each status, what ekb_update transition_to accepts; statuses alone do not say which move is legal.
    categories = [...by].map(([id, statuses]) => ({ id, statuses,
      moves: Object.fromEntries(statuses.map((s) => [s, nextStatuses(db, id, s)]).filter(([, n]) => n.length)),
      ext_schema: EXT_SCHEMA_NAMES[id] ?? 'OpenExt' }));
    return categories;
  } finally { db.close(); }
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * ekb_health (spec 8): never throws; every failure becomes a warning and a degraded field. `entry` is the entry point
 * the hooks run, this package's by default (ruling F4).
 */
export function health(cwd: string, o: { entry?: string } = {}): HealthReport {
  const warnings: string[] = [];
  const attempt = <T>(fn: () => T, fallback: T): T => {
    try { return fn(); } catch (e) { warnings.push(message(e)); return fallback; }
  };
  let loc: ProjectLocation | null = null;
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) warnings.push(`cwd must be an absolute path: ${String(cwd)}`);
  else if (!attempt(() => fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory(), false)) {
    warnings.push(`cwd is not an existing directory: ${cwd}`);
  } else loc = attempt(() => findProject(cwd), null);
  // T8j: health reports a missing project database; it does not create one.
  const dbMissing = loc !== null && !fs.existsSync(loc.dbPath);
  if (dbMissing) warnings.push(`project database missing: ${loc!.dbPath}`);
  // R-18: a live database under a sync root (a local one the owner forced) can be corrupted by the sync client.
  if (loc && isSyncedPath(loc.dbPath)) warnings.push(`the database folder is under a synced folder: ${path.dirname(loc.dbPath)}`);
  const config = attempt(readMachineConfig, null);
  const globalEnabled = config?.global.enabled ?? true;
  const globalExists = globalEnabled && fs.existsSync(globalDbPath());

  const db: HealthReport['db'] = { path: loc?.dbPath ?? globalDbPath(), ok: false, wal: false, integrity_quick: null, schema_version: null };
  let counts: HealthReport['counts'] = null;
  attempt(() => {
    if (dbMissing || (!loc && !globalExists)) return;
    const conn = loc ? openProjectDb(loc) : openGlobalDb();
    try {
      db.wal = (conn.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode === 'wal';
      db.integrity_quick = String((conn.prepare('PRAGMA quick_check').get() as { quick_check: string }).quick_check);
      db.schema_version = schemaVersion(conn);
      db.ok = db.integrity_quick === 'ok';
      counts = Object.fromEntries((conn.prepare(`SELECT category, count(*) AS n FROM entries WHERE archived_at IS NULL
          GROUP BY category ORDER BY category`).all() as { category: string; n: number }[]).map((r) => [r.category, r.n]));
    } finally { conn.close(); }
  }, undefined);
  // With a project open, the global database is checked too, so a broken one is reported.
  if (loc && globalExists) attempt(() => openGlobalDb().close(), undefined);
  // Ruling 7: a hook whose installed entry point is gone does not block, so the guard would be silently off.
  warnings.push(...attempt(missingHookEntries, []));
  const entry = o.entry ?? entryPoint(path.resolve(import.meta.dirname, '..', '..'));
  const hookState = hookStates(entry);
  if (Object.values(hookState).includes('legacy')) {
    warnings.push('EKB hooks in the Claude Code settings are from another version or install; run ekb setup --apply');
  }
  const update = attempt(() => updateNotice(), null);
  if (update !== null) warnings.push(update);
  // Plan ruling 6: only a stale skill warns; absent is a choice (--skip skill).
  for (const name of SKILLS) {
    if (attempt(() => skillState(path.resolve(entry, '..', '..', '..'), name), 'absent') === 'stale') {
      warnings.push(`the /${name} skill in the Claude Code skills folder is not this version's; run ekb setup --apply`);
    }
  }

  return {
    version: VERSION,
    data_dir: profileDir(),
    project: loc && { id: loc.marker.id, name: loc.marker.name, root: loc.root, db_path: loc.dbPath, db_location: loc.marker.db },
    global: { enabled: globalEnabled, db_path: globalDbPath() },
    db,
    capabilities: {
      contract: 1, categories: attempt(seededCategories, []), repo_copy: false, tools: [...TOOL_NAMES], review: 'flag',
      // Ruling S1: the same answer the hooks enforce.
      receipts: hookState.PostToolUse !== 'absent', strict: strictMode(), idempotency: 'source_key',
    },
    counts,
    last_backup: attempt(() => (loc ? lastBackup(backupDir(loc), loc.marker.id)
      : globalExists ? lastBackup(backupDir('global'), 'global') : null), null),
    warnings,
  };
}
