import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import * as z from 'zod/v4';
import { nowIso } from '../db/time.ts';
import { DROPPED } from '../retrieval/context.ts';
import { createEntryIn, getEntry, listRevisions, updateEntryIn } from '../repo/entries.ts';
import { EkbError } from '../repo/errors.ts';
import { writeAudit } from '../repo/audit.ts';
import { addLinkIn, listLinks } from '../repo/links.ts';
import { withTx } from '../repo/tx.ts';
import type { Entry, EntryPatch, Evidence } from '../repo/types.ts';
import { type Ctx, dbFor } from './context.ts';
import { checkDuplicates, type CheckInput, fingerprintOf } from './dedup.ts';
import { extKeysFor, extSchemaFor } from './extSchemas.ts';
import { fullRecord, nextStatuses } from './read.ts';
import { observationOf, reassessOnLinkIn } from './reassess.ts';
import { assertNotProjectPrivate, displayRef, parseRef, resolveEntry, type Scope } from './refs.ts';
import { strandedWarning } from './review.ts';
import { assertNoSecrets, CAPS, cleanText } from './validate.ts';

const str = z.string().max(CAPS.str);
export const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'] as const;
const keys = z.array(z.string().min(1).max(CAPS.tagLen)).max(CAPS.tagItems);

const FIELDS = {
  title: z.string().min(CAPS.titleMin).max(CAPS.titleMax),
  summary: z.string().max(CAPS.summary),
  body: z.string().max(CAPS.body),
  severity: z.enum(SEVERITIES).nullable(),
  appliesPaths: z.array(z.string().min(1).max(CAPS.pathLen)).max(CAPS.pathItems),
  appliesVersions: str.nullable(),
  ext: z.record(z.string(), z.unknown())
    .refine((e) => JSON.stringify(e).length <= CAPS.ext, `ext is over ${CAPS.ext} characters when serialized`),
  evidence: z.array(z.looseObject({ kind: str })
    .refine((e) => JSON.stringify(e).length <= CAPS.str, `an evidence item is over ${CAPS.str} characters`))
    .max(CAPS.evidenceItems),
  tags: keys,
  components: keys,
};

const CreateSchema = z.strictObject({
  category: str,
  title: FIELDS.title,
  summary: FIELDS.summary,
  body: FIELDS.body.optional(),
  severity: FIELDS.severity.optional(),
  epistemic: z.enum(['observation', 'inference', 'recommendation']).optional(),
  sourceKey: str.nullable().optional(),
  legacyRef: str.nullable().optional(),
  source: str.nullable().optional(),
  ext: FIELDS.ext.optional(),
  tags: keys.optional(),
  components: keys.optional(),
  appliesPaths: FIELDS.appliesPaths.optional(),
  appliesVersions: FIELDS.appliesVersions.optional(),
  evidence: FIELDS.evidence.optional(),
  acknowledgeCandidates: z.array(z.strictObject({ ref: str, reason: z.string().trim().min(1).max(CAPS.reason) }))
    .max(CAPS.evidenceItems).optional(),
  // 0.2.4: create and move to this status in one transaction (a decision the owner already made).
  transitionTo: str.optional(),
  reason: z.string().min(1).max(CAPS.reason).optional(),
}).refine((c) => c.transitionTo === undefined || c.reason !== undefined, 'reason is required with transitionTo');
export type CreateInput = z.input<typeof CreateSchema>;

/** A string Date can parse into a year the review_due column accepts (four digits). */
function isoable(v: string): boolean {
  const t = new Date(v).getTime();
  return !Number.isNaN(t) && new Date(t).getUTCFullYear() >= 1000 && new Date(t).getUTCFullYear() <= 9999;
}

const PatchSchema = z.strictObject({
  title: FIELDS.title.optional(),
  summary: FIELDS.summary.optional(),
  body: FIELDS.body.optional(),
  severity: FIELDS.severity.optional(),
  epistemic: z.enum(['observation', 'inference', 'recommendation', 'verified', 'approved']).optional(),
  ext: FIELDS.ext.optional(),
  tags: keys.optional(),
  components: keys.optional(),
  appliesPaths: FIELDS.appliesPaths.optional(),
  appliesVersions: FIELDS.appliesVersions.optional(),
  evidence: FIELDS.evidence.optional(),
  supersededBy: str.optional(),
  reviewDue: z.string().refine(isoable, 'reviewDue must be a date').transform((v) => new Date(v).toISOString()).nullable().optional(),
});
export type RecordPatch = z.input<typeof PatchSchema>;

/** Maps the ekb_update snake_case patch keys to the service patch; undefined keys are dropped. */
export function patchFromWire(p: Record<string, unknown>): RecordPatch {
  return Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined)
    .map(([k, v]) => [k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()), v])) as RecordPatch;
}

const reason = z.string().min(1).max(CAPS.reason);
const revision = z.number().int().min(1);

const UpdateSchema = z.strictObject({ ref: str, expectedRevision: revision, patch: PatchSchema, transitionTo: str.optional(), reason });
const ArchiveSchema = z.strictObject({ ref: str, expectedRevision: revision, reason });
export const LINK_TYPES = ['relates_to', 'duplicates', 'supersedes', 'caused_by', 'mitigates', 'resolves', 'blocks',
  'verified_by', 'derived_from'] as const;
const LinkSchema = z.strictObject({ fromRef: str, toRef: str, type: z.enum(LINK_TYPES), note: str.optional() });
const VerifySchema = z.strictObject({
  ref: str, expectedRevision: revision, method: str, result: z.enum(['pass', 'fail']),
  evidence: z.strictObject({ kind: str, ref: str, summary: str }),
});

const ISSUES = ['known_issue', 'open_issue', 'security_finding'];
const CLOSE_ARCHIVES = ['open_issue', 'security_finding', 'debt'];

/** How to retire an issue, finding or debt from its status, for a refused archive or superseded_by. */
function closeHint(status: string, category: string): string {
  if (status === 'verified' || (status === 'resolved' && category === 'debt')) return 'move it to closed, which archives it';
  if (status === 'resolved') return 'record the passing check with ekb_record_verification, then move it to closed, which archives it';
  return 'step it through to resolved, record the passing check with ekb_record_verification, then move it to closed, '
    + 'which archives it; a won\'t fix stays the owner\'s call. To move it to another record, create that record, '
    + 'ekb_link it (supersedes) and close this one';
}

/** Ruling T3f: only recordVerification writes kind 'verification' evidence. */
function assertNoForgedVerification(evidence: { kind: string }[] | undefined): void {
  if (evidence?.some((x) => x.kind === 'verification')) {
    throw new EkbError('VALIDATION', 'evidence of kind verification is written only by a recorded verification',
      'use ekb_record_verification');
  }
}

/** Ruling T3f: becoming verified needs the latest recorded verification to be a pass. */
function assertLatestVerificationPassed(ref: string, evidence: { kind: string; [k: string]: unknown }[]): void {
  const last = evidence.findLast((x) => x.kind === 'verification');
  if (last?.result !== 'pass') {
    throw new EkbError('EVIDENCE_REQUIRED', `${ref} has no passing verification as its latest`, 'use ekb_record_verification');
  }
}

function parse<T extends z.ZodType>(schema: T, v: unknown, what: string, hint?: string): z.output<T> {
  const r = schema.safeParse(v);
  if (!r.success) throw new EkbError('VALIDATION', `invalid ${what}: ${z.prettifyError(r.error)}`, hint, r.error.issues);
  return r.data;
}

// The hint names the fields, so an agent that guessed a key from another category can correct it instead of retrying.
const parseExt = (category: string, ext: unknown): Record<string, unknown> => {
  const keys = extKeysFor(category);
  return parse(extSchemaFor(category), ext, `${category} ext`,
    keys && `${category} ext takes: ${keys.join(', ')}`) as Record<string, unknown>;
};

const SAME = ['category', 'title', 'summary', 'body', 'severity', 'ext', 'tags', 'components', 'applies_paths',
  'applies_versions', 'evidence'];

/** Ruling 3: the create input equals the revision-1 snapshot on the content fields. */
function sameContent(snap: Record<string, unknown>, input: CreateInput): boolean {
  const ext = extSchemaFor(String(input.category)).safeParse(input.ext ?? {});
  const want: Record<string, unknown> = {
    category: input.category, title: input.title, summary: input.summary, body: input.body ?? '',
    severity: input.severity ?? null, ext: ext.success ? ext.data : input.ext, tags: input.tags ?? [],
    components: input.components ?? [], applies_paths: input.appliesPaths ?? [],
    applies_versions: input.appliesVersions ?? null, evidence: input.evidence ?? [],
  };
  const val = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : v) as unknown;
  return SAME.every((k) => isDeepStrictEqual(['ext', 'tags', 'components', 'applies_paths', 'evidence'].includes(k)
    ? val(snap[k]) : snap[k], want[k]));
}

/** A security_finding's ext.related_risk_ref must name a risk in the same database. */
function relatedRisk(db: DatabaseSync, scope: Scope, category: string, ref: unknown): Entry | null {
  if (category !== 'security_finding' || typeof ref !== 'string') return null;
  const p = parseRef(ref);
  const risk = p.scope === scope ? getEntry(db, p.ref) : null;
  if (risk?.category !== 'risk') {
    throw new EkbError('VALIDATION', `related_risk_ref ${ref} is not a ${scope} risk`, 'name a risk in the same knowledge base');
  }
  return risk;
}

/**
 * Ruling T4e: after a non-risk entry changes, every same-database accepted or mitigated risk linked to it is reassessed,
 * but only when a fact the scope check reads changed: a status move or a text edit brings no new evidence.
 */
function reassessLinkedRisks(ctx: Ctx, db: DatabaseSync, entryId: string, before: Entry): void {
  const e = getEntry(db, entryId)!;
  if (e.category === 'risk' || isDeepStrictEqual(observationOf(before), observationOf(e))) return;
  for (const l of listLinks(db, e.id)) {
    const risk = l.otherId ? getEntry(db, l.otherId) : null;
    if (risk?.category === 'risk') reassessOnLinkIn(db, risk, e, ctx.actor, ctx.channel);
  }
}

/** Ruling FR-a: the longest full entry a write may leave, so that ekb_get (capped at 24,000) can always read it back. */
export const READ_MAX = 22_000;

function assertReadable(db: DatabaseSync, id: string, scope: Scope): void {
  const n = JSON.stringify(fullRecord(getEntry(db, id)!, scope)).length;
  if (n > READ_MAX) {
    throw new EkbError('LIMIT', `the record would be ${n} characters when read in full, over ${READ_MAX}`,
      'split the record or shorten body/ext');
  }
}

type Created = { id: string; ref: string; revision: number; scope: Scope; created: boolean; status: string; warning?: string };

export function createRecord(ctx: Ctx, input: CreateInput, scope: Scope = 'project'): Created {
  return withTx(dbFor(ctx, scope), () => createRecordIn(ctx, input, scope));
}

/** createRecord's body: needs the caller's transaction. */
export function createRecordIn(ctx: Ctx, input: CreateInput, scope: Scope = 'project'): Created {
  const db = dbFor(ctx, scope);
  const raw = cleanText(input);
  // P3: the source_key decides first, before any other check.
  if (typeof raw?.sourceKey === 'string') {
    const hit = db.prepare('SELECT id FROM entries WHERE source_key = ?').get(raw.sourceKey) as { id: string } | undefined;
    if (hit) {
      if (!sameContent(listRevisions(db, hit.id)[0]!.snapshot, raw)) {
        throw new EkbError('SOURCE_CONFLICT', `source_key ${raw.sourceKey} already holds different content`,
          'use a new source_key, or update the existing entry');
      }
      const e = getEntry(db, hit.id)!;
      return { id: e.id, ref: e.ref, revision: e.revision, scope, created: false, status: e.status };
    }
  }
  const data = parse(CreateSchema, raw, 'record');
  const ext = parseExt(data.category, data.ext ?? {});
  const { acknowledgeCandidates: acks, transitionTo, reason: why, ...full } = { ...data, ext };
  assertNoForgedVerification(full.evidence);
  assertNoSecrets(data);
  assertNotProjectPrivate(ctx, scope, [data]);
  const risk = relatedRisk(db, scope, full.category, ext.related_risk_ref);
  // Spec 8: search before create; every strong candidate needs an acknowledgement.
  const check: CheckInput = { category: full.category, title: full.title, summary: full.summary,
    symptomOrEvidence: typeof ext.symptom === 'string' ? ext.symptom : '', components: full.components ?? [] };
  const { candidates } = checkDuplicates(ctx, check, scope);
  // Ruling T4f: the scope is part of the ref, so global:K-1 does not acknowledge the project's K-1.
  const key = (s: Scope, r: string) => `${s}:${r}`;
  const acked = new Set((acks ?? []).map((a) => { const p = parseRef(a.ref); return key(p.scope, p.ref); }));
  const missing = candidates.filter((c) => !acked.has(key(c.scope, c.ref)));
  if (missing.length) {
    // Ruling T4h: print refs the caller can copy into acknowledgeCandidates.
    const refs = missing.map((c) => (c.scope === 'global' ? `global:${c.ref}` : c.ref)).join(', ');
    throw new EkbError('DUPLICATE_CANDIDATES', `likely duplicates: ${refs}`,
      `update the existing entry, or acknowledge each of ${refs} with acknowledgeCandidates [{ref, reason}]`, { candidates });
  }
  const e = createEntryIn(db, { ...full, evidence: full.evidence as Evidence[] | undefined, fingerprint: fingerprintOf(check),
    actor: ctx.actor }, ctx.channel);
  assertReadable(db, e.id, scope);
  if (acks?.length) {
    writeAudit(db, { actor: ctx.actor, channel: ctx.channel, entryId: e.id, action: 'acknowledge_candidates',
      detail: { ref: e.ref, acknowledged: acks } });
  }
  if (risk) {
    addLinkIn(db, { fromId: e.id, toId: risk.id, type: 'relates_to', actor: ctx.actor }, ctx.channel);
    reassessOnLinkIn(db, risk, e, ctx.actor, ctx.channel);
  }
  // 0.2.4: the transition runs with every ekb_update check; a refusal rolls the creation back too.
  if (transitionTo !== undefined) {
    updateRecordIn(ctx, { ref: displayRef(scope, e.ref), expectedRevision: 1, patch: {}, transitionTo, reason: why! });
  }
  const now = getEntry(db, e.id)!;
  return { id: now.id, ref: now.ref, revision: now.revision, scope, created: true, status: now.status,
    ...withWarning(now, scope) };
}

type PreparedUpdate = { db: DatabaseSync; scope: Scope; row: Entry; expectedRevision: number; reason: string; patch: EntryPatch };

/** Every check updateRecord makes and the normalized patch it would write; no writes. */
function prepareUpdate(ctx: Ctx, args: { ref: string; expectedRevision: number; patch: RecordPatch;
  transitionTo?: string; reason: string }): PreparedUpdate {
  const a = cleanText(args);
  const { scope, db, row } = resolveEntry(ctx, a?.ref);
  const u = parse(UpdateSchema, a, 'update');
  const { supersededBy, ...patch } = u.patch;
  if (patch.ext !== undefined) patch.ext = parseExt(row.category, patch.ext);
  assertNoForgedVerification(patch.evidence);
  // Handoff 15: replacing evidence keeps the recorded verification history, in order, after the caller's items.
  if (patch.evidence !== undefined) {
    patch.evidence = [...patch.evidence, ...row.evidence.filter((x) => x.kind === 'verification')];
    if (patch.evidence.length > CAPS.evidenceItems) {
      throw new EkbError('VALIDATION', `evidence is over ${CAPS.evidenceItems} items with the recorded verifications`);
    }
  }
  assertNoSecrets(u);
  assertNotProjectPrivate(ctx, scope, [u.patch, u.reason]);
  if (row.revision !== u.expectedRevision) {
    throw new EkbError('STALE_REVISION', `expected revision ${u.expectedRevision}, current ${row.revision}`);
  }
  let superseder: string | undefined;
  if (supersededBy !== undefined) {
    // M7: the superseder is a ref in the row's own database.
    const p = parseRef(supersededBy);
    if (p.scope !== scope) throw new EkbError('VALIDATION', `superseded_by ${supersededBy} must be a ${scope} ref`);
    const s = getEntry(db, p.ref);
    if (!s) throw new EkbError('NOT_FOUND', `no ${scope} entry ${p.ref}`);
    if (s.id === row.id) throw new EkbError('VALIDATION', `${row.ref} cannot supersede itself`);
    // Owner 2026-12-15: superseding an unfinished issue, finding or debt puts it on the owner's review list.
    const to = u.transitionTo ?? row.status;
    if (CLOSE_ARCHIVES.includes(row.category) && !DROPPED.has(to)) {
      throw new EkbError('VALIDATION', `${row.ref} is ${to}: close it instead of superseding it`, closeHint(to, row.category));
    }
    superseder = s.id;
  }
  if (u.transitionTo === 'verified' || (patch.epistemic === 'verified' && row.epistemic !== 'verified')) {
    assertLatestVerificationPassed(row.ref, (patch.evidence ?? row.evidence) as { kind: string }[]);
  }
  if (u.transitionTo !== undefined) {
    const t = db.prepare('SELECT system_only FROM lifecycle_transitions WHERE category = ? AND from_status = ? AND to_status = ?')
      .get(row.category, row.status, u.transitionTo) as { system_only: number } | undefined;
    if (!t) {
      const next = nextStatuses(db, row.category, row.status);
      throw new EkbError('INVALID_TRANSITION', `${row.category} ${row.status} -> ${u.transitionTo} is not a transition`,
        next.length ? `${row.category} from ${row.status} can move to: ${next.join(', ')}` : `${row.category} from ${row.status} has no moves`);
    }
    if (t.system_only) {
      throw new EkbError('INVALID_TRANSITION', `${row.category} ${row.status} -> ${u.transitionTo} is not allowed here`,
        'written only by reassessment');
    }
  }
  // Owner 2026-12-14: a done open issue, security finding or debt is archived as it closes.
  const archive = u.transitionTo === 'closed' && CLOSE_ARCHIVES.includes(row.category) && !row.archivedAt;
  return { db, scope, row, expectedRevision: u.expectedRevision, reason: u.reason,
    patch: { ...patch, evidence: patch.evidence as Evidence[] | undefined, status: u.transitionTo, supersededBy: superseder,
      ...(archive ? { archivedAt: nowIso() } : {}) } };
}

/** The warning field for a record a write leaves stranded (0.2.4), or nothing. */
const withWarning = (e: Entry, scope: Scope): { warning?: string } => {
  const warning = strandedWarning(e, scope);
  return warning === undefined ? {} : { warning };
};

export function updateRecord(ctx: Ctx, args: { ref: string; expectedRevision: number; patch: RecordPatch;
  transitionTo?: string; reason: string }): { revision: number; status: string; warning?: string } {
  const db = dbFor(ctx, parseRef(cleanText(args)?.ref).scope);
  return withTx(db, () => updateRecordIn(ctx, args));
}

/** updateRecord's body: needs the caller's transaction. */
export function updateRecordIn(ctx: Ctx, args: { ref: string; expectedRevision: number; patch: RecordPatch;
  transitionTo?: string; reason: string }): { revision: number; status: string; warning?: string } {
  const { scope, db, row, expectedRevision, reason, patch } = prepareUpdate(ctx, args);
  const e = updateEntryIn(db, row.id, expectedRevision, patch, ctx.actor, reason, ctx.channel);
  assertReadable(db, e.id, scope);
  reassessLinkedRisks(ctx, db, e.id, row);
  // I3 (spec 5.3): exploitation evidence added to the risk itself is compared with its own accepted scope.
  if (row.category === 'risk'
    && patch.evidence?.some((x) => x.kind === 'exploitation' && !row.evidence.some((y) => isDeepStrictEqual(x, y)))) {
    reassessOnLinkIn(db, e, e, ctx.actor, ctx.channel);
  }
  const now = getEntry(db, e.id)!;
  return { revision: now.revision, status: now.status, ...withWarning(now, scope) };
}

export function archiveRecord(ctx: Ctx, args: { ref: string; expectedRevision: number; reason: string }): { ok: true } {
  const a = parse(ArchiveSchema, cleanText(args), 'archive');
  const db = dbFor(ctx, parseRef(a.ref).scope);
  assertNoSecrets(a);
  return withTx(db, () => {
    const { scope, row } = resolveEntry(ctx, a.ref);
    assertNotProjectPrivate(ctx, scope, [a.reason]);
    if (row.archivedAt) throw new EkbError('VALIDATION', `${row.ref} is already archived`);
    // Owner 2026-12-15: an issue, finding or debt is closed, which archives it; archived by hand it lands on the
    // owner's review list. Only a dropped one (won't fix, superseded, ...) is archived by hand.
    if (CLOSE_ARCHIVES.includes(row.category) && !DROPPED.has(row.status)) {
      throw new EkbError('VALIDATION', `${row.ref} is ${row.status}: close it instead of archiving it`, closeHint(row.status, row.category));
    }
    const patch = { archivedAt: nowIso() };
    updateEntryIn(db, row.id, a.expectedRevision, patch, ctx.actor, a.reason, ctx.channel);
    assertReadable(db, row.id, scope);
    return { ok: true as const };
  });
}

export function linkRecords(ctx: Ctx, args: { fromRef: string; toRef: string; type: string; note?: string }): { ok: true } {
  const a = parse(LinkSchema, cleanText(args), 'link');
  assertNoSecrets(a);
  const from = parseRef(a.fromRef);
  const to = parseRef(a.toRef);
  if (from.scope === 'global' && to.scope === 'project') {
    throw new EkbError('VALIDATION', 'a global record cannot link to a project record', 'link from the project record instead');
  }
  assertNotProjectPrivate(ctx, from.scope, [a.note]);
  const db = dbFor(ctx, from.scope);
  return withTx(db, () => {
    const src = resolveEntry(ctx, a.fromRef).row;
    const dst = resolveEntry(ctx, a.toRef).row;
    const same = from.scope === to.scope;
    if (same && src.id === dst.id) throw new EkbError('VALIDATION', 'a record cannot link to itself');
    // Rulings T4d/T4g and I2: a risk is never linked across databases, so no link skips its reassessment.
    if (!same && (dst.category === 'risk' || src.category === 'risk')) {
      throw new EkbError('VALIDATION', dst.category === 'risk' ? `${a.toRef} is a global risk`
        : `${a.fromRef} is a risk; it cannot link to a global record`,
      'record the finding in the global database, or link it to a project risk');
    }
    addLinkIn(db, { fromId: src.id, ...(same ? { toId: dst.id } : { toGlobalId: dst.id }), type: a.type,
      ...(a.note !== undefined ? { note: a.note } : {}), actor: ctx.actor }, ctx.channel);
    // Spec 5.3: evidence linked to an accepted or mitigated risk is compared with its scope.
    if (same) {
      for (const [r, o] of [[src, dst], [dst, src]] as const) {
        if (r.category === 'risk' && o.category !== 'risk') reassessOnLinkIn(db, r, o, ctx.actor, ctx.channel);
      }
    }
    return { ok: true as const };
  });
}

export function recordVerification(ctx: Ctx, args: { ref: string; expectedRevision: number; method: string;
  result: 'pass' | 'fail'; evidence: { kind: string; ref: string; summary: string } }): { revision: number; verifiedAt: string | null } {
  const a = parse(VerifySchema, cleanText(args), 'verification');
  const db = dbFor(ctx, parseRef(a.ref).scope);
  assertNoSecrets(a);
  return withTx(db, () => {
    const { scope, row } = resolveEntry(ctx, a.ref);
    assertNotProjectPrivate(ctx, scope, [a.method, a.evidence]);
    const at = nowIso();
    const { kind, ref, summary } = a.evidence;
    const evidence = [...row.evidence,
      { kind: 'verification', source_kind: kind, ref, summary, method: a.method, result: a.result, at }];
    if (evidence.length > CAPS.evidenceItems) throw new EkbError('VALIDATION', `${row.ref} already has ${CAPS.evidenceItems} evidence items`);
    const verify = a.result === 'pass' && row.status === 'resolved' && ISSUES.includes(row.category);
    const e = updateEntryIn(db, row.id, a.expectedRevision, { evidence, ...(verify ? { status: 'verified', verifiedAt: at } : {}) },
      ctx.actor, `verification ${a.result}: ${a.method}`.slice(0, CAPS.reason), ctx.channel);
    assertReadable(db, e.id, scope);
    reassessLinkedRisks(ctx, db, e.id, row);
    return { revision: e.revision, verifiedAt: e.verifiedAt };
  });
}
