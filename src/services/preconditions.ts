import { execFileSync } from 'node:child_process';
import * as z from 'zod/v4';
import { nowIso } from '../db/time.ts';
import { writeAudit } from '../repo/audit.ts';
import { flagForReviewIn, getEntry } from '../repo/entries.ts';
import type { Entry } from '../repo/types.ts';
import { EkbError } from '../repo/errors.ts';
import { insertRunIn } from '../repo/runs.ts';
import { withTx } from '../repo/tx.ts';
import { ulid } from '../repo/ulid.ts';
import { type Check, evaluateCheck } from './checks.ts';
import { type Ctx, requireProject } from './context.ts';
import { suiteForCommand } from './patterns.ts';
import { projectEntry } from './refs.ts';
import { assertNoSecrets, CAPS, cleanText, globHits, relPathInside } from './validate.ts';

export { suiteForCommand };

/** Active project preconditions of a suite (or all when null), filtered by files. Project only: global ones never gate. */
export function activePreconditions(ctx: Ctx, suite: string | null, files?: string[]): Entry[] {
  const { loc, db } = requireProject(ctx);
  // I1: an empty files list is no filter (ruling T6e), never a filter that hides every path-scoped precondition.
  const rel = files?.length ? files.map((f) => relPathInside(loc.root, f)) : undefined;
  const ids = db.prepare(`SELECT id FROM entries WHERE category = 'test_precondition' AND status = 'active'
      AND archived_at IS NULL AND (? IS NULL OR ext_test_suite = ? OR ext_test_suite IS NULL) ORDER BY id`).all(suite, suite) as { id: string }[];
  return ids.map(({ id }) => getEntry(db, id)!)
    .filter((e) => !rel || !e.appliesPaths.length || e.appliesPaths.some((g) => globHits(rel, g)));
}

export type PreconditionItem = { ref: string; title: string; blocking: boolean; check?: Check; pass?: boolean; detail?: string };

/** Active project preconditions for a suite (or all), filtered by files; evaluated in parallel when asked. */
export async function listPreconditions(ctx: Ctx, args: { suite?: string; command?: string; files?: string[]; evaluate?: boolean }):
  Promise<{ suite: string | null; preconditions: PreconditionItem[] }> {
  // Everything that touches the database runs before the first await, so a caller may close ctx afterwards.
  const { loc, db } = requireProject(ctx);
  const a = cleanText(args);
  const suite = a.suite ?? (a.command !== undefined ? suiteForCommand(loc.marker, a.command) : null);
  // Ruling T7b: a command that matches no gate is not a governed test run.
  if (suite === null && a.command !== undefined) return { suite: null, preconditions: [] };
  if (a.files && a.files.length > CAPS.files) throw new EkbError('VALIDATION', `files is over ${CAPS.files} items`);
  const items: PreconditionItem[] = activePreconditions(ctx, suite, a.files).map((e) => {
    const check = e.ext.check as Check | undefined;
    return { ref: e.ref, title: e.title, blocking: e.ext.blocking === true, ...(check ? { check } : {}) };
  });
  if (a.evaluate) {
    await Promise.all(items.map(async (p) => {
      if (p.check) Object.assign(p, await evaluateCheck(loc.root, p.check));
    }));
  }
  return { suite, preconditions: items };
}

const str = z.string().max(CAPS.str);
export const RUN_KINDS = ['test', 'audit', 'qa', 'build', 'gate'] as const;
export const RUN_RESULTS = ['pass', 'fail', 'blocked', 'error', 'unknown'] as const;
export const FAILURE_CLASSES = ['app_defect', 'test_defect', 'environment', 'invalid_assumption', 'known_limitation'] as const;
const RunSchema = z.strictObject({
  kind: z.enum(RUN_KINDS),
  suite: str.optional(),
  command: str.optional(),
  result: z.enum(RUN_RESULTS),
  failureClass: z.enum(FAILURE_CLASSES).optional(),
  summary: z.string().max(CAPS.summary),
  relatedRefs: z.array(str).max(CAPS.evidenceItems).optional(),
});
/** Loose on purpose: kind, result and failureClass arrive from callers as plain strings and are validated here. */
export type RunInput = { kind: string; suite?: string; command?: string; result: string; failureClass?: string;
  summary: string; relatedRefs?: string[] };

/** One line of git output, or null on any failure; ruling F10: at most 2 s. */
export function gitOut(root: string, args: string[]): string | null {
  try {
    return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
      timeout: 2_000, killSignal: 'SIGKILL' }).trim() || null;
  } catch {
    return null;
  }
}

/** Records one workflow run in the project database, with its audit row. */
export function recordRun(ctx: Ctx, args: RunInput): { runId: string } {
  const { loc, db } = requireProject(ctx);
  const r = RunSchema.safeParse(cleanText(args));
  if (!r.success) throw new EkbError('VALIDATION', `invalid run: ${z.prettifyError(r.error)}`, undefined, r.error.issues);
  const a = r.data;
  assertNoSecrets([a.summary, a.command ?? '', a.suite ?? '']);
  const refs = a.relatedRefs ?? [];
  const now = nowIso();
  const row = {
    id: ulid(), kind: a.kind, suite: a.suite ?? null, command: a.command ?? null, session_id: null,
    git_branch: gitOut(loc.root, ['symbolic-ref', '--short', 'HEAD']), git_commit: gitOut(loc.root, ['rev-parse', 'HEAD']),
    started_at: now, finished_at: now, result: a.result, precondition_results: '[]',
    failure_class: a.failureClass ?? null, summary: a.summary,
  };
  return withTx(db, () => {
    // M7: each related ref resolves through parseRef; a global: ref is VALIDATION.
    insertRunIn(db, row, ctx.actor, ctx.channel, refs.map((r) => projectEntry(ctx, r).ref));
    return { runId: row.id };
  });
}

const OverrideSchema = z.strictObject({
  ref: str.min(1), suite: str.min(1), hours: z.number().gt(0).max(24), reason: z.string().min(1).max(CAPS.reason),
});

/**
 * Ruling 3 (R-03): a gate override lets one active blocking precondition of a suite be skipped for at most 24 hours.
 * It is an audit event, not an entry change: the content and revision stay, and the precondition is flagged for review.
 */
export function overrideGate(ctx: Ctx, args: { ref: string; suite: string; hours: number; reason: string }, now = nowIso()):
  { ref: string; suite: string; until: string } {
  const { db } = requireProject(ctx);
  const r = OverrideSchema.safeParse(cleanText(args));
  if (!r.success) throw new EkbError('VALIDATION', `invalid gate override: ${z.prettifyError(r.error)}`, undefined, r.error.issues);
  const a = r.data;
  assertNoSecrets(a);
  const end = new Date(Date.parse(now) + a.hours * 3_600_000);
  if (Number.isNaN(end.getTime())) throw new EkbError('VALIDATION', `now is not a usable time: ${now}`);
  const until = end.toISOString();
  return withTx(db, () => {
    const e = projectEntry(ctx, a.ref);
    if (e.category !== 'test_precondition' || e.status !== 'active' || e.archivedAt || e.ext.blocking !== true
      || (e.ext.test_suite ?? a.suite) !== a.suite) {
      throw new EkbError('VALIDATION', `${a.ref} is not an active blocking precondition of suite ${a.suite}`);
    }
    writeAudit(db, { actor: ctx.actor, channel: ctx.channel, entryId: e.id, action: 'gate_override',
      detail: { ref: e.ref, suite: a.suite, until, reason: a.reason } });
    flagForReviewIn(db, e.id);
    return { ref: e.ref, suite: a.suite, until };
  });
}
