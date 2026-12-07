import { EkbError } from '../../repo/errors.ts';
import type { Severity } from '../../repo/types.ts';
import { dbFor } from '../../services/context.ts';
import { auditEvents, type Compact, getRecord, searchRecords } from '../../services/read.ts';
import { type Command, inContext, type Invocation } from '../run.ts';

const num = (v: unknown): number | undefined => (v === undefined ? undefined : Number(v));
const list = (v: unknown): string[] | undefined => (Array.isArray(v) && v.length ? (v as string[]) : undefined);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const GLOBAL = { global: { type: 'boolean' as const } };

/** Runs fn in a project context, or a global-only one with --global. */
const read = <T>(inv: Invocation, fn: Parameters<typeof inContext<T>>[1]): T => {
  if (inv.opts.global !== true) return inContext(inv.cwd, fn);
  // dbFor names a disabled or broken global database; searchRecords alone would say there is no project.
  return inContext(inv.cwd, (ctx) => { dbFor(ctx, 'global'); return fn(ctx); }, { globalOnly: true });
};

/** With --global a ref without the prefix addresses the global database. */
const refArg = (inv: Invocation): string => {
  const ref = inv.args[0];
  if (ref === undefined) throw new EkbError('VALIDATION', 'a ref is required');
  return inv.opts.global === true && !ref.startsWith('global:') ? `global:${ref}` : ref;
};

const line = (c: Compact): string =>
  [c.scope === 'global' ? `global:${c.ref}` : c.ref, c.category, c.status, c.severity ?? '-', c.title].join('  ');

export const READ: Record<string, Command> = {
  search: {
    usage: 'search [query] [--category c]... [--status s]... [--severity-min s] [--tag t]... [--component k]... [--file f]... [--limit n] [--offset n] [--global]',
    options: { category: { type: 'string', multiple: true }, status: { type: 'string', multiple: true },
      'severity-min': { type: 'string' }, tag: { type: 'string', multiple: true }, component: { type: 'string', multiple: true },
      file: { type: 'string', multiple: true }, limit: { type: 'string' }, offset: { type: 'string' }, ...GLOBAL },
    run: (inv) => {
      const o = inv.opts;
      const query = inv.args[0];
      const args = { ...(query !== undefined ? { query } : {}), ...(list(o.category) ? { categories: list(o.category)! } : {}),
        ...(list(o.status) ? { status: list(o.status)! } : {}), ...(str(o['severity-min']) ? { severityMin: str(o['severity-min']) as Severity } : {}),
        ...(list(o.tag) ? { tags: list(o.tag)! } : {}), ...(list(o.component) ? { components: list(o.component)! } : {}),
        ...(list(o.file) ? { files: list(o.file)! } : {}), ...(o.limit !== undefined ? { limit: num(o.limit)! } : {}),
        ...(o.offset !== undefined ? { offset: num(o.offset)! } : {}) };
      return read(inv, (ctx) => searchRecords(ctx, args));
    },
    text: (r) => (r as { results: Compact[] }).results.map(line).join('\n'),
  },
  get: {
    usage: 'get <ref> [--compact] [--history] [--relations] [--revision n] [--global]',
    options: { compact: { type: 'boolean' }, history: { type: 'boolean' }, relations: { type: 'boolean' },
      revision: { type: 'string' }, ...GLOBAL },
    run: (inv) => {
      const o = inv.opts;
      const ref = refArg(inv);
      return read(inv, (ctx) => getRecord(ctx, { ref, full: o.compact !== true, history: o.history === true,
        relations: o.relations === true, ...(o.revision !== undefined ? { revision: num(o.revision)! } : {}) }));
    },
  },
  history: {
    usage: 'history <ref> [--revision n] [--global]',
    options: { revision: { type: 'string' }, ...GLOBAL },
    run: (inv) => {
      const ref = refArg(inv);
      const revision = inv.opts.revision;
      return read(inv, (ctx) => getRecord(ctx, revision !== undefined ? { ref, revision: num(revision)! }
        : { ref, history: true, full: false }));
    },
  },
  audit: {
    usage: 'audit [--entry <ref>] [--since <iso>] [--limit n] [--global]',
    options: { entry: { type: 'string' }, since: { type: 'string' }, limit: { type: 'string' }, ...GLOBAL },
    run: (inv) => {
      const o = inv.opts;
      const global = o.global === true;
      const entry = str(o.entry);
      const args = { ...(entry ? { entry: global && !entry.startsWith('global:') ? `global:${entry}` : entry } : {}),
        ...(str(o.since) ? { since: str(o.since)! } : {}), ...(o.limit !== undefined ? { limit: num(o.limit)! } : {}) };
      return read(inv, (ctx) => auditEvents(ctx, args, global ? 'global' : 'project'));
    },
  },
};
