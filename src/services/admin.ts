import * as z from 'zod/v4';
import { nowIso } from '../db/time.ts';
import { writeAudit } from '../repo/audit.ts';
import { EkbError } from '../repo/errors.ts';
import { withTx } from '../repo/tx.ts';
import { type Ctx, dbFor } from './context.ts';
import { reassessDue } from './reassess.ts';
import type { Scope } from './refs.ts';
import { assertNoSecrets, cleanText } from './validate.ts';

const ComponentSchema = z.strictObject({
  key: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, 'a component key is lower case letters, digits, . _ -, up to 64 characters'),
  name: z.string().min(1).max(200).optional(),
  pathGlobs: z.array(z.string().min(1).max(260)
    .refine((g) => !/^([/\\]|[A-Za-z]:)/.test(g), 'a glob is relative')
    .refine((g) => !g.split(/[/\\]/).includes('..'), 'a glob has no .. segment')).max(50).optional(),
});

/** Upserts a component by key (spec 7.2: its globs make retrieval component-aware) and audits it. */
export function addComponent(ctx: Ctx, c: { key: string; name?: string; pathGlobs?: string[] }, scope: Scope = 'project'):
  { key: string; name: string; path_globs: string[]; created: boolean } {
  const r = ComponentSchema.safeParse(cleanText(c));
  if (!r.success) throw new EkbError('VALIDATION', `invalid component: ${z.prettifyError(r.error)}`, undefined, r.error.issues);
  assertNoSecrets(r.data);
  const { key, name = key, pathGlobs = [] } = r.data;
  const db = dbFor(ctx, scope);
  return withTx(db, () => {
    const created = db.prepare('SELECT 1 FROM components WHERE key = ?').get(key) === undefined;
    db.prepare(`INSERT INTO components (key, name, path_globs) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET name = excluded.name, path_globs = excluded.path_globs`).run(key, name, JSON.stringify(pathGlobs));
    writeAudit(db, { actor: ctx.actor, channel: ctx.channel, action: 'component', detail: { key, name, path_globs: pathGlobs, created } });
    return { key, name, path_globs: pathGlobs, created };
  });
}

export type DueItem = { ref: string; title: string; status: string; review_due: string | null; reason: 'expired' | 'due' };

/** Spec 5.3, 9.2: expires lapsed acceptances, then lists the unarchived risks that are expired or past their review date. */
export function reviewDue(ctx: Ctx, scope: Scope = 'project', now = nowIso()): { expired_now: string[]; items: DueItem[] } {
  const db = dbFor(ctx, scope);
  const expired_now = reassessDue(db, ctx.actor, ctx.channel, now);
  const rows = db.prepare(`SELECT ref, title, status, review_due FROM entries WHERE category = 'risk' AND archived_at IS NULL
      AND (status = 'expired' OR review_due <= ?) ORDER BY ref`).all(now) as
    { ref: string; title: string; status: string; review_due: string | null }[];
  return { expired_now, items: rows.map((r) => ({ ...r, reason: r.status === 'expired' ? 'expired' : 'due' })) };
}
