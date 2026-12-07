import type { DatabaseSync } from 'node:sqlite';
import { getEntry } from '../repo/entries.ts';
import { EkbError } from '../repo/errors.ts';
import type { Entry } from '../repo/types.ts';
import { type Ctx, dbFor } from './context.ts';

export type Scope = 'project' | 'global';

/** 'global:STD-3' addresses the global database; anything else the project database. */
export function parseRef(ref: string): { scope: Scope; ref: string } {
  if (typeof ref !== 'string') throw new EkbError('VALIDATION', 'a ref must be a string');
  const global = ref.startsWith('global:');
  const r = (global ? ref.slice('global:'.length) : ref).trim();
  if (!r) throw new EkbError('VALIDATION', `empty ref: ${ref}`);
  return { scope: global ? 'global' : 'project', ref: r };
}

/** M7: a ref that must name a project entry; a global: ref is VALIDATION, not NOT_FOUND. */
export function projectEntry(ctx: Ctx, ref: string): Entry {
  if (parseRef(ref).scope === 'global') throw new EkbError('VALIDATION', `${ref} must be a project ref`, 'name an entry in this project');
  return resolveEntry(ctx, ref).row;
}

export function resolveEntry(ctx: Ctx, ref: string): { scope: Scope; db: DatabaseSync; row: Entry } {
  const p = parseRef(ref);
  const db = dbFor(ctx, p.scope);
  const row = getEntry(db, p.ref);
  if (!row) throw new EkbError('NOT_FOUND', `no ${p.scope} entry ${p.ref}`);
  return { scope: p.scope, db, row };
}

/** A ref as the caller types it: global entries carry the global: prefix. */
export const displayRef = (scope: Scope, ref: string): string => (scope === 'global' ? `global:${ref}` : ref);

function flatText(v: unknown): string {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map(flatText).join('\n');
  if (v !== null && typeof v === 'object') return Object.entries(v).map(([k, x]) => `${k}\n${flatText(x)}`).join('\n');
  return v === undefined ? '' : String(v);
}

/** Spec 6: a global record must not name the current project's root path or one of its component keys. */
export function assertNotProjectPrivate(ctx: Ctx, scope: Scope, texts: unknown[]): void {
  if (scope !== 'global' || !ctx.project) return;
  const norm = (s: string) => s.replaceAll('\\', '/').toLowerCase();
  const text = norm(flatText(texts));
  const root = norm(ctx.project.loc.root).replace(/\/+$/, '');
  if (text.includes(root)) {
    throw new EkbError('VALIDATION', 'a global record names this project\'s root path', 'remove project-private details from global records');
  }
  for (const { key } of ctx.project.db.prepare('SELECT key FROM components').all() as { key: string }[]) {
    const k = norm(key).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Whole-token match, so a key like 'db' does not refuse 'mongodb'.
    if (new RegExp(`(^|[^a-z0-9])${k}($|[^a-z0-9])`).test(text)) {
      throw new EkbError('VALIDATION', `a global record names this project's component ${key}`,
        'remove project-private details from global records');
    }
  }
}
