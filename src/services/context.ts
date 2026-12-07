import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { harden } from '../db/harden.ts';
import { openGlobalDb, openProjectDb } from '../db/open.ts';
import * as z from 'zod/v4';
import { backupDir, globalDbPath, profileDir } from '../db/paths.ts';
import { findProject, type ProjectLocation } from '../project/discover.ts';
import { EkbError } from '../repo/errors.ts';
import type { Channel } from '../repo/types.ts';

export type { Channel } from '../repo/types.ts';

export type Ctx = {
  cwd: string;
  channel: Channel;
  actor: string;
  project: { loc: ProjectLocation; db: DatabaseSync } | null;
  global: DatabaseSync | null;
  globalEnabled: boolean;
  /** True when the global database exists and is enabled but failed to open; see warnings. */
  globalDegraded: boolean;
  warnings: string[];
};

export type MachineConfig = { global: { enabled: boolean }; backup: { copyTo: string | null }; strict: boolean };

const ConfigSchema = z.strictObject({
  global: z.strictObject({ enabled: z.boolean() }).optional(),
  backup: z.strictObject({ copyTo: z.string().refine((p) => path.isAbsolute(p)).nullable() }).optional(),
  strict: z.boolean().optional(),
});

/**
 * Reads <profile>/config.json; a missing file means the defaults, with the global database off as setup gives a new
 * computer (owner 2026-12-06). A file without the key keeps it on, as setup does. Anything unexpected is CONFIG_INVALID.
 */
export function readMachineConfig(): MachineConfig {
  const file = path.join(profileDir(), 'config.json');
  let raw: unknown = { global: { enabled: false } };
  if (fs.existsSync(file)) {
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      throw new EkbError('CONFIG_INVALID', `Unreadable machine config: ${file}`, `Fix or delete ${file}.`);
    }
  }
  const parsed = ConfigSchema.safeParse(raw);
  if (!parsed.success) throw new EkbError('CONFIG_INVALID', `Invalid machine config: ${file}`, `Fix or delete ${file}.`);
  return { global: { enabled: parsed.data.global?.enabled ?? true }, backup: { copyTo: parsed.data.backup?.copyTo ?? null }, strict: parsed.data.strict ?? false };
}

/**
 * globalOnly skips project discovery, so ctx.project is null and reads see the global database only (ruling 11).
 */
export type ContextOptions = { globalOnly?: boolean };

export function openContext(cwd: string, channel: Channel, opts: ContextOptions = {}): Ctx {
  if (!path.isAbsolute(cwd)) throw new EkbError('VALIDATION', `cwd must be an absolute path: ${cwd}`);
  if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    throw new EkbError('VALIDATION', `cwd is not an existing directory: ${cwd}`);
  }
  const ctx: Ctx = {
    cwd, channel, actor: channel === 'mcp' ? 'agent' : os.userInfo().username,
    project: null, global: null, globalEnabled: true, globalDegraded: false, warnings: [],
  };
  try {
    const loc = opts.globalOnly ? null : findProject(cwd);
    if (loc) {
      if (!fs.existsSync(loc.dbPath)) {
        throw new EkbError('DB_UNAVAILABLE', `project database is missing: ${loc.dbPath}`,
          `restore a backup with: ekb restore <backup file> --replace-live (backups: ${backupDir(loc)})`);
      }
      const db = openProjectDb(loc);
      ctx.project = { loc, db };
      harden(db);
    }
    ctx.globalEnabled = readMachineConfig().global.enabled;
  } catch (e) {
    closeContext(ctx);
    throw e;
  }
  if (ctx.globalEnabled && fs.existsSync(globalDbPath())) {
    let g: DatabaseSync | null = null;
    try {
      g = openGlobalDb();
      harden(g);
      ctx.global = g;
    } catch (e) {
      g?.close();
      ctx.globalDegraded = true;
      ctx.warnings.push(`global database unavailable: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return ctx;
}

export function closeContext(ctx: Ctx): void {
  if (ctx.project?.db.isOpen) ctx.project.db.close();
  if (ctx.global?.isOpen) ctx.global.close();
}

export function withContext<T>(cwd: string, channel: Channel, fn: (ctx: Ctx) => T, opts?: ContextOptions): T {
  const ctx = openContext(cwd, channel, opts);
  try {
    return fn(ctx);
  } finally {
    closeContext(ctx);
  }
}

export function requireProject(ctx: Ctx): { loc: ProjectLocation; db: DatabaseSync } {
  if (!ctx.project) {
    throw new EkbError('PROJECT_NOT_INITIALIZED', `No EKB project at or above ${ctx.cwd}`, 'run ekb init');
  }
  return ctx.project;
}

export function dbFor(ctx: Ctx, scope: 'project' | 'global'): DatabaseSync {
  if (scope === 'project') return requireProject(ctx).db;
  if (ctx.global) return ctx.global;
  if (ctx.globalDegraded) {
    throw new EkbError('GLOBAL_DISABLED', 'The global knowledge base failed to open', ctx.warnings.join('; '));
  }
  throw new EkbError('GLOBAL_DISABLED', 'The global knowledge base is not available', 'run ekb setup --global on');
}
