import { schemaVersion } from '../../db/migrate.ts';
import { globalDbPath } from '../../db/paths.ts';
import { userMcp } from '../../install/claude.ts';
import { EkbError } from '../../repo/errors.ts';
import { dbFor } from '../../services/context.ts';
import { addComponent, type DueItem, reviewDue } from '../../services/admin.ts';
import { health, type HealthReport } from '../../services/health.ts';
import { initWithVault } from '../../services/vaultImport.ts';
import type { Ctx } from '../../services/context.ts';
import type { Scope } from '../../services/refs.ts';
import { type Command, inContext, type Invocation } from '../run.ts';

const GLOBAL = { global: { type: 'boolean' as const } };

/** Runs fn in a project context, or a global-only one with --global. */
const scoped = <T>(inv: Invocation, fn: (ctx: Ctx, scope: Scope) => T): T => {
  if (inv.opts.global !== true) return inContext(inv.cwd, (ctx) => fn(ctx, 'project'));
  return inContext(inv.cwd, (ctx) => { dbFor(ctx, 'global'); return fn(ctx, 'global'); }, { globalOnly: true });
};

export const ADMIN: Record<string, Command> = {
  init: {
    usage: 'init [--name <name>] [--db local|profile] [--force] [--vault <dir>]',
    options: { name: { type: 'string' }, db: { type: 'string' }, force: { type: 'boolean' }, vault: { type: 'string' } },
    run({ opts, cwd, io }) {
      if (opts.db !== undefined && opts.db !== 'local' && opts.db !== 'profile') {
        throw new EkbError('VALIDATION', `--db must be local or profile, not ${String(opts.db)}`);
      }
      const { loc, state, import: imported } = initWithVault(cwd, { name: opts.name as string | undefined, db: opts.db,
        force: opts.force === true, vault: opts.vault as string | undefined });
      if (state !== 'created' && (opts.name !== undefined || opts.db !== undefined || opts.force === true)) {
        io.err('notice: this project already exists; --name, --db and --force were ignored');
      }
      try {
        if (userMcp() !== 'ours') io.err('warning: the EKB MCP server is not registered on this computer; run ekb setup');
      } catch (e) {
        io.err(`warning: cannot read the Claude user configuration (${e instanceof Error ? e.message : String(e)}); run ekb setup after fixing it`);
      }
      if (loc.marker.allow_synced) io.err('warning: a live database in a synced folder can be corrupted by the sync client');
      for (const p of imported?.problems ?? []) io.err(`not imported: ${p}`);
      if ((imported?.restored ?? 0) > 0) {
        io.err('restored records come back unreviewed; the final backup holds the review marks (ekb restore <file> --replace-live)');
      }
      return { id: loc.marker.id, name: loc.marker.name, root: loc.root, db_path: loc.dbPath, db_location: loc.marker.db, state,
        import: imported };
    },
  },
  // Opening a context migrates both databases; this reports where they stand.
  migrate: {
    usage: 'migrate',
    run: ({ cwd }) => inContext(cwd, (ctx) => ({
      project: ctx.project && { db_path: ctx.project.loc.dbPath, schema_version: schemaVersion(ctx.project.db) },
      global: ctx.global && { db_path: globalDbPath(), schema_version: schemaVersion(ctx.global) },
    })),
  },
  health: {
    usage: 'health',
    run: ({ cwd }) => health(cwd),
    // Ruling 12: a project whose database is missing or fails quick_check is unavailable.
    exit: (r) => ((r as HealthReport).project !== null && !(r as HealthReport).db.ok ? 3 : 0),
  },
  'component add': {
    usage: 'component add <key> [--name <name>] [--glob <glob>]... [--global]',
    options: { name: { type: 'string' }, glob: { type: 'string', multiple: true }, ...GLOBAL },
    run: (inv) => {
      const key = inv.args[0];
      if (key === undefined) throw new EkbError('VALIDATION', 'a component key is required');
      const globs = inv.opts.glob as string[] | undefined;
      const c = { key, ...(typeof inv.opts.name === 'string' ? { name: inv.opts.name } : {}), ...(globs ? { pathGlobs: globs } : {}) };
      return scoped(inv, (ctx, scope) => addComponent(ctx, c, scope));
    },
  },
  'review-due': {
    usage: 'review-due [--global]',
    options: GLOBAL,
    run: (inv) => scoped(inv, (ctx, scope) => reviewDue(ctx, scope)),
    text: (r) => {
      const { expired_now, items } = r as { expired_now: string[]; items: DueItem[] };
      const lines = items.map((i) => [i.ref, i.reason, i.status, i.review_due ?? '-', i.title].join('  '));
      if (expired_now.length) lines.unshift(`expired now: ${expired_now.join(', ')}`);
      return lines.length ? lines.join('\n') : 'nothing due';
    },
  },
};
