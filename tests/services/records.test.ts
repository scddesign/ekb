import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDb, openGlobalDb } from '../../src/db/open.ts';
import { initProject } from '../../src/project/discover.ts';
import { listAudit } from '../../src/repo/audit.ts';
import { getEntry } from '../../src/repo/entries.ts';
import { EkbError } from '../../src/repo/errors.ts';
import { listLinks } from '../../src/repo/links.ts';
import { type Ctx, withContext } from '../../src/services/context.ts';
import { archiveRecord, createRecord, linkRecords, recordVerification, updateRecord } from '../../src/services/records.ts';
import { fullRecord, getRecord } from '../../src/services/read.ts';
import { parseRef } from '../../src/services/refs.ts';
import { sandbox } from '../helpers.ts';

const code = (c: string, hint?: RegExp) => (err: unknown) =>
  err instanceof EkbError && err.code === c && (!hint || hint.test(err.hint ?? ''));

/** A project (and optionally a global database) opened on the mcp channel. */
function withProject(fn: (ctx: Ctx) => void, opts: { global?: boolean } = {}): void {
  const sb = sandbox();
  try {
    const dir = sb.mkdir('proj');
    sb.gitInit(dir);
    initProject(dir, { name: 'rec', db: 'profile' });
    if (opts.global) openGlobalDb().close();
    withContext(dir, 'mcp', fn);
  } finally { sb.cleanup(); }
}

/** The owner's terminal in miniature (P2): a plain, unhardened connection. */
function plain<T>(ctx: Ctx, fn: (db: ReturnType<typeof openDb>) => T): T {
  const db = openDb(ctx.project!.loc.dbPath);
  try { return fn(db); } finally { db.close(); }
}

/** Stamps an entry owner-reviewed at its current revision with a raw update of the review columns only. */
function stampOwner(ctx: Ctx, ref: string): void {
  plain(ctx, (db) => db.prepare(`UPDATE entries SET reviewed_revision = revision, reviewed_by = 'owner',
    reviewed_at = '2026-12-01T00:00:00.000Z', review_note = 'checked' WHERE ref = ?`).run(ref));
  const e = getEntry(ctx.project!.db, ref)!;
  assert.deepEqual([e.reviewedBy, e.reviewedRevision], ['owner', e.revision], `${ref} stamped`);
}

/** Design: needs attention is review_required = 1 and not owner-reviewed at the current revision. */
function assertNeedsAttention(ctx: Ctx, ref: string): void {
  const e = getEntry(ctx.project!.db, ref)!;
  assert.equal(e.reviewRequired, 1, ref);
  assert.ok(!(e.reviewedBy === 'owner' && e.reviewedRevision === e.revision), `${ref} is still owner-reviewed`);
}

const ki = { category: 'known_issue', title: 'Worker port stays open', summary: 'The worker keeps its port' };

function walk(ctx: Ctx, ref: string, statuses: string[]): number {
  let rev = getEntry(ctx.project!.db, ref)!.revision;
  for (const s of statuses) rev = updateRecord(ctx, { ref, expectedRevision: rev, patch: {}, transitionTo: s, reason: `to ${s}` }).revision;
  return rev;
}

function acceptedRisk(ctx: Ctx): { ref: string; revision: number } {
  const r = createRecord(ctx, { category: 'risk', title: 'Shared dev database', summary: 's', ext: { likelihood: 2 } });
  const rev = walk(ctx, r.ref, ['under_assessment', 'pending_acceptance']);
  const out = updateRecord(ctx, { ref: r.ref, expectedRevision: rev, patch: {}, transitionTo: 'accepted', reason: 'accepted' });
  assert.equal(out.status, 'accepted');
  return { ref: r.ref, revision: out.revision };
}

/** A lesson marked epistemic approved; returns its ref and revision. */
function approvedLesson(ctx: Ctx, title = 'Check ports first'): { ref: string; revision: number } {
  const l = createRecord(ctx, { category: 'lesson', title, summary: 's' });
  const revision = updateRecord(ctx, { ref: l.ref, expectedRevision: 1, patch: { epistemic: 'approved' }, reason: 'approved' }).revision;
  return { ref: l.ref, revision };
}

test('parseRef reads the global: prefix', () => {
  assert.deepEqual(parseRef('global:STD-3'), { scope: 'global', ref: 'STD-3' });
  assert.deepEqual(parseRef('KI-1'), { scope: 'project', ref: 'KI-1' });
  assert.throws(() => parseRef('global:'), code('VALIDATION'));
});

test('create validates ext per category', () => withProject((ctx) => {
  assert.throws(() => createRecord(ctx, { category: 'risk', title: 'A risk', summary: 's', ext: { likelihood: 9 } }), code('VALIDATION'));
  assert.throws(() => createRecord(ctx, { ...ki, epistemic: 'approved' as never }), code('VALIDATION'));
  assert.throws(() => createRecord(ctx, { ...ki, ext: { nope: 'x' } }), code('VALIDATION'));
  assert.throws(() => createRecord(ctx, { ...ki, title: 'ab' }), code('VALIDATION'));
  assert.throws(() => createRecord(ctx, { ...ki, ext: { symptom: 'x'.repeat(3_000), command: 'y'.repeat(3_000),
    root_cause: 'z'.repeat(3_000), wrong_way: 'w'.repeat(3_000), right_way: 'v'.repeat(3_000), verify: 'u'.repeat(3_000),
    workaround: 't'.repeat(3_000) } }), code('VALIDATION'), 'serialized ext over 20,000 characters');
  const r = createRecord(ctx, { ...ki, ext: { symptom: 'port 4000 busy' } });
  assert.deepEqual([r.ref, r.revision, r.scope, r.created], ['KI-1', 1, 'project', true]);
}));

test('an unknown ext key names the category\'s fields in the hint, on create and update (owner 2026-12-08)', () => withProject((ctx) => {
  // The failing call from a real session: a risk recorded with keys only other categories have.
  const hint = /risk ext takes: likelihood, impact, .*acceptance_rationale, owner, approver, approval_date/;
  assert.throws(() => createRecord(ctx, { category: 'risk', title: 'Deferred CSP header', summary: 's',
    ext: { decision: 'defer', decided_by: 'owner' } }), code('VALIDATION', hint));
  const r = createRecord(ctx, { category: 'risk', title: 'Deferred CSP header', summary: 's' });
  assert.throws(() => updateRecord(ctx, { ref: r.ref, expectedRevision: r.revision, patch: { ext: { decided_by: 'owner' } },
    reason: 'r' }), code('VALIDATION', hint));
}));

test('create refuses secrets (spec 12)', () => withProject((ctx) => {
  assert.throws(() => createRecord(ctx, { ...ki, body: 'set password=hunter2 in .env' }), code('VALIDATION'));
  // Control characters are stripped before the scan, so they cannot split the word.
  assert.throws(() => createRecord(ctx, { ...ki, summary: 'pass\u0000word: hunter2' }), code('VALIDATION'));
  assert.throws(() => createRecord(ctx, { ...ki, ext: { command: 'curl https://u:pw@example.com' } }), code('VALIDATION'));
}));

test('global create refuses project-private text (spec 6)', () => withProject((ctx) => {
  plain(ctx, (db) => db.prepare("INSERT INTO components (key, name) VALUES ('billing-api', 'Billing API')").run());
  const root = ctx.project!.loc.root;
  const std = { category: 'standard', title: 'Use UTC timestamps', summary: 'Store times in UTC' };
  for (const bad of [
    { body: `see ${root}\\src` },
    { body: `see ${root.replaceAll('\\', '/').toUpperCase()}/src` },
    { title: 'Rules for BILLING-API calls' },
    { ext: { note: 'applies to billing-api only' } },
    { tags: ['billing-api'] },
    { evidence: [{ kind: 'note', summary: 'seen in billing-api' }] },
    { source: `${root}/docs/runbook.md` },
  ]) assert.throws(() => createRecord(ctx, { ...std, ...bad }, 'global'), code('VALIDATION'), JSON.stringify(bad));
  const g = createRecord(ctx, { ...std, body: 'billing in general is fine' }, 'global');
  assert.deepEqual([g.ref, g.scope, g.created], ['STD-1', 'global', true]);
  // The same text is fine in the project itself.
  assert.equal(createRecord(ctx, { ...std, title: 'Rules for billing-api calls' }).created, true);
}, { global: true }));

test('source_key idempotency (ruling 3)', () => withProject((ctx) => {
  const input = { ...ki, sourceKey: 'runbook:KI-006', tags: ['ports'], ext: { symptom: 'busy' } };
  const a = createRecord(ctx, input);
  const b = createRecord(ctx, { ...input, ext: { symptom: 'busy' }, tags: ['ports'] });
  assert.deepEqual([b.created, b.id, b.ref], [false, a.id, a.ref]);
  updateRecord(ctx, { ref: a.ref, expectedRevision: 1, patch: { title: 'Worker port stays open (edited)' }, reason: 'edit' });
  const c = createRecord(ctx, input);
  assert.deepEqual([c.created, c.id, c.revision], [false, a.id, 2]);
  assert.throws(() => createRecord(ctx, { ...input, title: 'Another title' }), code('SOURCE_CONFLICT'));
  // P3: the source_key check runs before validation.
  assert.throws(() => createRecord(ctx, { ...input, title: 'x' }), code('SOURCE_CONFLICT'));
}));

test('update refuses system_only targets (spec 5.1)', () => withProject((ctx) => {
  const risk = acceptedRisk(ctx);
  assert.throws(() => updateRecord(ctx, { ref: risk.ref, expectedRevision: risk.revision, patch: {}, transitionTo: 'reopened', reason: 'r' }),
    code('INVALID_TRANSITION', /written only by reassessment/));
  const k = createRecord(ctx, ki);
  // ekb_get names the legal moves up front, the same list the refusal hint gives.
  const next = getRecord(ctx, { ref: k.ref }).next_statuses as string[];
  assert.ok(next.length > 0 && !next.includes('closed'));
  assert.throws(() => updateRecord(ctx, { ref: k.ref, expectedRevision: 1, patch: {}, transitionTo: 'closed', reason: 'r' }),
    code('INVALID_TRANSITION', new RegExp(`^known_issue from open can move to: ${next.join(', ')}$`)));
  assert.throws(() => updateRecord(ctx, { ref: k.ref, expectedRevision: 1, patch: { status: 'investigating' } as never, reason: 'r' }),
    code('VALIDATION'));
  assert.equal(getEntry(ctx.project!.db, k.ref)!.status, 'open');
  // Every listed move is accepted.
  for (const s of next) {
    const c = createRecord(ctx, { ...ki, title: `Move to ${s}`, summary: `try ${s}` });
    updateRecord(ctx, { ref: c.ref, expectedRevision: 1, patch: {}, transitionTo: s, reason: 'r' });
    assert.equal(getEntry(ctx.project!.db, c.ref)!.status, s);
  }
}));

test('update passes trigger errors through', () => withProject((ctx) => {
  const k = createRecord(ctx, ki);
  assert.throws(() => updateRecord(ctx, { ref: k.ref, expectedRevision: 5, patch: { summary: 'x' }, reason: 'r' }), code('STALE_REVISION'));
  const r = createRecord(ctx, { category: 'risk', title: 'A risk', summary: 's' });
  const rev = walk(ctx, r.ref, ['under_assessment', 'pending_acceptance']);
  assert.equal(updateRecord(ctx, { ref: r.ref, expectedRevision: rev, patch: {}, transitionTo: 'accepted', reason: 'r' }).status,
    'accepted');
  // supersededBy is a ref, resolved in the same database.
  const k2 = createRecord(ctx, { ...ki, title: 'Second issue' });
  assert.throws(() => updateRecord(ctx, { ref: k2.ref, expectedRevision: 1, patch: { supersededBy: 'KI-99' }, reason: 'r' }), code('NOT_FOUND'));
}));

test('archiving an accepted decision or risk succeeds and flags it (was spec 8)', () => withProject((ctx) => {
  const db = ctx.project!.db;
  const d = createRecord(ctx, { category: 'decision', title: 'Use SQLite', summary: 's' });
  const drev = walk(ctx, d.ref, ['accepted']);
  assert.equal(getEntry(db, d.ref)!.reviewRequired, 0);
  assert.deepEqual(archiveRecord(ctx, { ref: d.ref, expectedRevision: drev, reason: 'old' }), { ok: true });
  assert.ok(getEntry(db, d.ref)!.archivedAt);
  assert.equal(getEntry(db, d.ref)!.reviewRequired, 1);

  // A risk and an approved lesson are flagged from the start, so each starts owner-reviewed.
  const r = acceptedRisk(ctx);
  stampOwner(ctx, r.ref);
  assert.deepEqual(archiveRecord(ctx, { ref: r.ref, expectedRevision: r.revision, reason: 'old' }), { ok: true });
  assert.ok(getEntry(db, r.ref)!.archivedAt);
  assertNeedsAttention(ctx, r.ref);

  const l = approvedLesson(ctx);
  stampOwner(ctx, l.ref);
  assert.deepEqual(archiveRecord(ctx, { ref: l.ref, expectedRevision: l.revision, reason: 'old' }), { ok: true });
  assertNeedsAttention(ctx, l.ref);

  const p = createRecord(ctx, { category: 'lesson', title: 'A draft lesson', summary: 's' });
  assert.deepEqual(archiveRecord(ctx, { ref: p.ref, expectedRevision: 1, reason: 'draft' }), { ok: true });
  assert.ok(getEntry(ctx.project!.db, p.ref)!.archivedAt);
}));

test('global update refuses project-private text in any patch field (spec 6)', () => withProject((ctx) => {
  plain(ctx, (db) => db.prepare("INSERT INTO components (key, name) VALUES ('billing-api', 'Billing API')").run());
  const g = createRecord(ctx, { category: 'standard', title: 'Use UTC timestamps', summary: 's' }, 'global');
  for (const patch of [{ tags: ['billing-api'] }, { components: ['billing-api'] }, { evidence: [{ kind: 'note', summary: 'billing-api' }] }]) {
    assert.throws(() => updateRecord(ctx, { ref: `global:${g.ref}`, expectedRevision: 1, patch, reason: 'r' }), code('VALIDATION'), JSON.stringify(patch));
  }
}, { global: true }));

test('an approved entry changes without approval and is flagged (was T3e)', () => withProject((ctx) => {
  const db = ctx.project!.db;
  const other = createRecord(ctx, { category: 'lesson', title: 'Another lesson', summary: 's' });
  const l = approvedLesson(ctx);
  stampOwner(ctx, l.ref);
  let rev = updateRecord(ctx, { ref: l.ref, expectedRevision: l.revision, patch: { title: 'Check the ports first' }, reason: 'r' }).revision;
  assert.equal(getEntry(db, l.ref)!.title, 'Check the ports first');
  assertNeedsAttention(ctx, l.ref);
  rev = recordVerification(ctx, { ref: l.ref, expectedRevision: rev, method: 'm', result: 'pass',
    evidence: { kind: 'test_run', ref: 'r', summary: 's' } }).revision;
  stampOwner(ctx, l.ref);
  assert.equal(updateRecord(ctx, { ref: l.ref, expectedRevision: rev, patch: {}, transitionTo: 'verified', reason: 'r' }).status, 'verified');
  assertNeedsAttention(ctx, l.ref);
  rev = getEntry(db, l.ref)!.revision;
  stampOwner(ctx, l.ref);
  updateRecord(ctx, { ref: l.ref, expectedRevision: rev, patch: { supersededBy: other.ref }, reason: 'r' });
  const e = getEntry(db, l.ref)!;
  assert.equal(e.supersededBy, other.id);
  assert.equal(e.revision, rev + 1);
  assertNeedsAttention(ctx, l.ref);
}));

test('link', () => withProject((ctx) => {
  const g = createRecord(ctx, { category: 'standard', title: 'Use UTC timestamps', summary: 's' }, 'global');
  const a = createRecord(ctx, ki);
  const b = createRecord(ctx, { ...ki, title: 'Another issue' });
  assert.deepEqual(linkRecords(ctx, { fromRef: a.ref, toRef: `global:${g.ref}`, type: 'relates_to' }), { ok: true });
  assert.deepEqual(linkRecords(ctx, { fromRef: a.ref, toRef: b.ref, type: 'duplicates', note: 'same port' }), { ok: true });
  assert.deepEqual(listLinks(ctx.project!.db, a.id).map((l) => [l.otherId, l.otherGlobalId, l.type]),
    [[null, g.id, 'relates_to'], [b.id, null, 'duplicates']]);
  assert.throws(() => linkRecords(ctx, { fromRef: a.ref, toRef: 'global:STD-99', type: 'relates_to' }), code('NOT_FOUND'));
  assert.throws(() => linkRecords(ctx, { fromRef: a.ref, toRef: 'KI-99', type: 'relates_to' }), code('NOT_FOUND'));
  assert.throws(() => linkRecords(ctx, { fromRef: a.ref, toRef: a.ref, type: 'relates_to' }), code('VALIDATION'));
  assert.throws(() => linkRecords(ctx, { fromRef: `global:${g.ref}`, toRef: a.ref, type: 'relates_to' }), code('VALIDATION'));
  assert.throws(() => linkRecords(ctx, { fromRef: a.ref, toRef: b.ref, type: 'likes' as never }), code('VALIDATION'));
}, { global: true }));

test('recordVerification', () => withProject((ctx) => {
  const evidence = { kind: 'verification', ref: 'run-42', summary: 'port check passes' };
  const k = createRecord(ctx, ki);
  const rev = walk(ctx, k.ref, ['investigating', 'confirmed', 'in_progress', 'resolved']);

  const fail = recordVerification(ctx, { ref: k.ref, expectedRevision: rev, method: 'tcp probe', result: 'fail', evidence });
  let e = getEntry(ctx.project!.db, k.ref)!;
  assert.deepEqual([e.status, e.evidence.length, fail.verifiedAt], ['resolved', 1, null]);
  assert.equal(e.evidence[0]!.result, 'fail');

  const pass = recordVerification(ctx, { ref: k.ref, expectedRevision: fail.revision, method: 'tcp probe', result: 'pass', evidence });
  e = getEntry(ctx.project!.db, k.ref)!;
  assert.equal(e.status, 'verified');
  assert.equal(e.verifiedAt, pass.verifiedAt);
  assert.ok(pass.verifiedAt);
  const item = e.evidence[1]!;
  assert.deepEqual(Object.keys(item).sort(), ['at', 'kind', 'method', 'ref', 'result', 'source_kind', 'summary']);
  assert.deepEqual([item.kind, item.source_kind, item.ref, item.summary, item.method, item.result],
    ['verification', 'verification', 'run-42', 'port check passes', 'tcp probe', 'pass']);
  assert.equal(item.at, pass.verifiedAt);

  const o = createRecord(ctx, { ...ki, title: 'An open issue' });
  const op = recordVerification(ctx, { ref: o.ref, expectedRevision: 1, method: 'manual', result: 'pass', evidence });
  e = getEntry(ctx.project!.db, o.ref)!;
  assert.deepEqual([e.status, e.evidence.length, e.verifiedAt, op.verifiedAt], ['open', 1, null, null]);
}));

test('T3f (ruling T1a): recordVerification fail on a verified known_issue is recorded and the status stays', () => withProject((ctx) => {
  const evidence = { kind: 'verification', ref: 'run-7', summary: 'port check' };
  const k = createRecord(ctx, ki);
  const rev = walk(ctx, k.ref, ['investigating', 'confirmed', 'in_progress', 'resolved']);
  const pass = recordVerification(ctx, { ref: k.ref, expectedRevision: rev, method: 'tcp probe', result: 'pass', evidence });
  recordVerification(ctx, { ref: k.ref, expectedRevision: pass.revision, method: 'tcp probe', result: 'fail', evidence });
  const e = getEntry(ctx.project!.db, k.ref)!;
  assert.equal(e.status, 'verified');
  assert.deepEqual(e.evidence.map((x) => [x.kind, x.result]), [['verification', 'pass'], ['verification', 'fail']]);
}));

test('recordVerification stores kind verification, keeping the caller kind as source_kind (concern 2)', () => withProject((ctx) => {
  const k = createRecord(ctx, ki);
  const rev = walk(ctx, k.ref, ['investigating', 'confirmed', 'in_progress', 'resolved']);
  const out = recordVerification(ctx, { ref: k.ref, expectedRevision: rev, method: 'suite', result: 'pass',
    evidence: { kind: 'test_run', ref: 'run-7', summary: 'green' } });
  const e = getEntry(ctx.project!.db, k.ref)!;
  assert.equal(e.status, 'verified');
  assert.ok(out.verifiedAt);
  assert.deepEqual([e.evidence[0]!.kind, e.evidence[0]!.source_kind], ['verification', 'test_run']);
}));

test('every write audits once with the context channel', () => withProject((ctx) => {
  const db = ctx.project!.db;
  const audits = (id: string) => listAudit(db, id).map((a) => `${a.action}:${a.channel}`);
  const a = createRecord(ctx, ki);
  const b = createRecord(ctx, { ...ki, title: 'Another issue' });
  assert.deepEqual(audits(a.id), ['create:mcp']);
  updateRecord(ctx, { ref: a.ref, expectedRevision: 1, patch: { summary: 'new' }, reason: 'r' });
  assert.deepEqual(audits(a.id), ['update:mcp', 'create:mcp']);
  linkRecords(ctx, { fromRef: a.ref, toRef: b.ref, type: 'relates_to' });
  assert.deepEqual(audits(a.id), ['link:mcp', 'update:mcp', 'create:mcp']);
  recordVerification(ctx, { ref: a.ref, expectedRevision: 2, method: 'm', result: 'fail', evidence: { kind: 'verification', ref: 'r', summary: 's' } });
  assert.deepEqual(audits(a.id).length, 4);
  const l = createRecord(ctx, { category: 'lesson', title: 'A draft lesson', summary: 's' });
  archiveRecord(ctx, { ref: l.ref, expectedRevision: 1, reason: 'draft' });
  assert.deepEqual(audits(l.id), ['update:mcp', 'create:mcp']);
  // A refused write leaves no audit row.
  assert.throws(() => updateRecord(ctx, { ref: b.ref, expectedRevision: 9, patch: { summary: 'x' }, reason: 'r' }));
  assert.deepEqual(audits(b.id), ['create:mcp']);
}));

test('recordVerification works on an approved entry (was review 1)', () => withProject((ctx) => {
  const db = ctx.project!.db;
  const l = approvedLesson(ctx);
  stampOwner(ctx, l.ref);
  const out = recordVerification(ctx, { ref: l.ref, expectedRevision: l.revision, method: 'm', result: 'fail',
    evidence: { kind: 'test_run', ref: 'r', summary: 's' } });
  assert.equal(out.revision, l.revision + 1);
  assert.equal(getEntry(db, l.ref)!.evidence.at(-1)!.kind, 'verification');
  assertNeedsAttention(ctx, l.ref);
}));

test('verified needs a passing recorded verification (ruling T3f)', () => withProject((ctx) => {
  const db = ctx.project!.db;
  const ev = { kind: 'test_run', ref: 'run-1', summary: 'suite' };
  const forged = { kind: 'verification', ref: 'x', summary: 'trust me', result: 'pass' };
  const hint = /use ekb_record_verification/;
  assert.throws(() => createRecord(ctx, { ...ki, evidence: [forged] }), code('VALIDATION', hint));

  const k = createRecord(ctx, ki);
  let rev = walk(ctx, k.ref, ['investigating', 'confirmed', 'in_progress', 'resolved']);
  assert.throws(() => updateRecord(ctx, { ref: k.ref, expectedRevision: rev, patch: { evidence: [forged] }, reason: 'r' }),
    code('VALIDATION', hint));
  // A recorded fail, then a direct transition to verified: refused.
  rev = recordVerification(ctx, { ref: k.ref, expectedRevision: rev, method: 'm', result: 'fail', evidence: ev }).revision;
  assert.throws(() => updateRecord(ctx, { ref: k.ref, expectedRevision: rev, patch: {}, transitionTo: 'verified', reason: 'r' }),
    code('EVIDENCE_REQUIRED'));

  // A lesson: a recorded pass, then the transition and epistemic verified both work.
  const l = createRecord(ctx, { category: 'lesson', title: 'Check ports first', summary: 's' });
  assert.throws(() => updateRecord(ctx, { ref: l.ref, expectedRevision: 1, patch: { epistemic: 'verified' }, reason: 'r' }),
    code('EVIDENCE_REQUIRED'));
  let lrev = recordVerification(ctx, { ref: l.ref, expectedRevision: 1, method: 'm', result: 'pass', evidence: ev }).revision;
  lrev = updateRecord(ctx, { ref: l.ref, expectedRevision: lrev, patch: {}, transitionTo: 'verified', reason: 'checked' }).revision;
  updateRecord(ctx, { ref: l.ref, expectedRevision: lrev, patch: { epistemic: 'verified' }, reason: 'checked' });
  const le = getEntry(db, l.ref)!;
  assert.deepEqual([le.status, le.epistemic], ['verified', 'verified']);

  // The issue: a recorded pass after the fail moves it to verified (resolved -> verified in recordVerification).
  const pass = recordVerification(ctx, { ref: k.ref, expectedRevision: rev, method: 'm', result: 'pass', evidence: ev });
  assert.ok(pass.verifiedAt);
  assert.equal(getEntry(db, k.ref)!.status, 'verified');
}));

test('a passing verification then the transition to verified works (ruling T3f)', () => withProject((ctx) => {
  // An issue verified by a recorded pass, reopened and resolved again: its latest recorded verification is a pass.
  const k = createRecord(ctx, ki);
  let rev = walk(ctx, k.ref, ['investigating', 'confirmed', 'in_progress', 'resolved']);
  rev = recordVerification(ctx, { ref: k.ref, expectedRevision: rev, method: 'm', result: 'pass',
    evidence: { kind: 'test_run', ref: 'r', summary: 's' } }).revision;
  rev = walk(ctx, k.ref, ['reopened', 'investigating', 'confirmed', 'in_progress', 'resolved']);
  const out = updateRecord(ctx, { ref: k.ref, expectedRevision: rev, patch: {}, transitionTo: 'verified', reason: 'r' });
  assert.equal(out.status, 'verified');
}));

test('global privacy covers reasons, verification, notes (review 3)', () => withProject((ctx) => {
  plain(ctx, (db) => db.prepare("INSERT INTO components (key, name) VALUES ('billing-api', 'Billing API')").run());
  const std = { category: 'standard', title: 'Use UTC timestamps', summary: 's' };
  const g = createRecord(ctx, std, 'global');
  const g2 = createRecord(ctx, { ...std, title: 'Use ISO dates' }, 'global');
  const ref = `global:${g.ref}`;
  assert.throws(() => updateRecord(ctx, { ref, expectedRevision: 1, patch: { summary: 'x' }, reason: 'billing-api asked' }), code('VALIDATION'));
  assert.throws(() => archiveRecord(ctx, { ref, expectedRevision: 1, reason: 'billing-api retired' }), code('VALIDATION'));
  assert.throws(() => recordVerification(ctx, { ref, expectedRevision: 1, method: 'ran billing-api tests', result: 'pass',
    evidence: { kind: 'test_run', ref: 'r', summary: 's' } }), code('VALIDATION'));
  assert.throws(() => recordVerification(ctx, { ref, expectedRevision: 1, method: 'm', result: 'pass',
    evidence: { kind: 'test_run', ref: 'billing-api/run-1', summary: 's' } }), code('VALIDATION'));
  assert.throws(() => linkRecords(ctx, { fromRef: ref, toRef: `global:${g2.ref}`, type: 'relates_to', note: 'see billing-api' }),
    code('VALIDATION'));
  // A note on a project-side link may name the project's components.
  const k = createRecord(ctx, ki);
  assert.deepEqual(linkRecords(ctx, { fromRef: k.ref, toRef: ref, type: 'relates_to', note: 'see billing-api' }), { ok: true });
  assert.equal(getEntry(ctx.global!, g.ref)!.revision, 1);
}, { global: true }));

test('refs are cleaned before the database is chosen (ruling T3g)', () => withProject((ctx) => {
  const g = createRecord(ctx, { category: 'standard', title: 'Use UTC timestamps', summary: 's' }, 'global');
  const out = updateRecord(ctx, { ref: `\u0007global:${g.ref}`, expectedRevision: 1, patch: { summary: 'new' }, reason: 'r' });
  assert.equal(out.revision, 2);
  assert.equal(getEntry(ctx.global!, g.ref)!.summary, 'new');
  recordVerification(ctx, { ref: `\u0007global:${g.ref}`, expectedRevision: 2, method: 'm', result: 'fail',
    evidence: { kind: 'test_run', ref: 'r', summary: 's' } });
  archiveRecord(ctx, { ref: `\u0007global:${g.ref}`, expectedRevision: 3, reason: 'r' });
  assert.ok(getEntry(ctx.global!, g.ref)!.archivedAt);
  assert.throws(() => updateRecord(ctx, { ref: '\u0007global:STD-99', expectedRevision: 1, patch: { summary: 'x' }, reason: 'r' }),
    (e: unknown) => code('NOT_FOUND')(e) && /STD-99/.test((e as Error).message) && !/01[0-9A-Z]{20,}/.test((e as Error).message));
}, { global: true }));

test('supersededBy cannot point at the entry itself (ruling T3g)', () => withProject((ctx) => {
  const k = createRecord(ctx, ki);
  assert.throws(() => updateRecord(ctx, { ref: k.ref, expectedRevision: 1, patch: { supersededBy: k.ref }, reason: 'r' }), code('VALIDATION'));
  assert.equal(getEntry(ctx.project!.db, k.ref)!.revision, 1);
}));

test('an evidence patch keeps recorded verification items (handoff 15)', () => withProject((ctx) => {
  const l = createRecord(ctx, { category: 'lesson', title: 'Check ports first', summary: 's' });
  let rev = recordVerification(ctx, { ref: l.ref, expectedRevision: 1, method: 'm', result: 'pass',
    evidence: { kind: 'test_run', ref: 'run-1', summary: 'suite' } }).revision;
  const recorded = getEntry(ctx.project!.db, l.ref)!.evidence[0];
  const note = { kind: 'note', ref: 'doc', summary: 'context' };
  rev = updateRecord(ctx, { ref: l.ref, expectedRevision: rev, patch: { evidence: [note] }, reason: 'r' }).revision;
  assert.deepEqual(getEntry(ctx.project!.db, l.ref)!.evidence, [note, recorded]);
  assert.equal(updateRecord(ctx, { ref: l.ref, expectedRevision: rev, patch: {}, transitionTo: 'verified', reason: 'r' }).status, 'verified');
}));

const words = (w: string, n: number) => `${w} `.repeat(Math.floor(n / (w.length + 1)));

test('FR-a: a create whose full entry serializes over 22,000 characters is LIMIT', () => withProject((ctx) => {
  assert.throws(() => createRecord(ctx, { ...ki, body: words('body', 19_500), ext: { symptom: words('symptom', 3_900),
    command: words('command', 3_900) } }), code('LIMIT', /split the record or shorten body\/ext/));
  assert.equal(ctx.project!.db.prepare('SELECT count(*) AS n FROM entries').get()!.n, 0);
  const ok = createRecord(ctx, { ...ki, body: words('body', 19_000) });
  assert.equal(ok.created, true);
}));

test('FR-a: an update whose full entry serializes over 22,000 characters is LIMIT', () => withProject((ctx) => {
  const r = createRecord(ctx, { ...ki, body: words('body', 19_000) });
  assert.throws(() => updateRecord(ctx, { ref: r.ref, expectedRevision: 1, patch: { ext: { symptom: words('symptom', 3_900) } },
    reason: 'grow' }), code('LIMIT', /split the record or shorten body\/ext/));
  assert.equal(getEntry(ctx.project!.db, r.ref)!.revision, 1);
}));

test('FR-a: an archive that would take the full entry over 22,000 characters is LIMIT and changes nothing', () => withProject((ctx) => {
  const r = createRecord(ctx, { ...ki, body: words('body', 19_000) });
  const size = () => JSON.stringify(fullRecord(getEntry(ctx.project!.db, r.ref)!, 'project')).length;
  // ext.symptom is stored twice (ext and ext_text), so pad it to about 300 under, then make the last step in body.
  updateRecord(ctx, { ref: r.ref, expectedRevision: 1, patch: { ext: { symptom: 'x'.repeat(Math.floor((22_000 - 300 - size()) / 2)) } }, reason: 'pad' });
  // 10 characters under the cap: archived_at going from null to a timestamp adds more than that.
  const body = String(getRecord(ctx, { ref: r.ref }).body);
  updateRecord(ctx, { ref: r.ref, expectedRevision: 2, patch: { body: body + 'y'.repeat(22_000 - 10 - size()) }, reason: 'pad' });
  assert.equal(size(), 22_000 - 10);
  assert.throws(() => archiveRecord(ctx, { ref: r.ref, expectedRevision: 3, reason: 'done' }), code('LIMIT', /split the record or shorten body\/ext/));
  const e = getEntry(ctx.project!.db, r.ref)!;
  assert.equal(e.revision, 3);
  assert.equal(e.archivedAt, null);
}));

test('a global blocking precondition from the mcp channel succeeds and is flagged (was FR-c)', () => withProject((ctx) => {
  const pc = { category: 'test_precondition', title: 'Shared runner online', summary: 's' };
  const flagged = (ref: string) => getEntry(ctx.global!, ref)!.reviewRequired;
  const c = createRecord(ctx, { ...pc, ext: { blocking: true } }, 'global');
  assert.equal(flagged(c.ref), 1);
  const g = createRecord(ctx, { ...pc, title: 'Licence server reachable', ext: { blocking: false } }, 'global');
  assert.equal(flagged(g.ref), 0);
  assert.equal(updateRecord(ctx, { ref: `global:${g.ref}`, expectedRevision: 1, patch: { ext: { blocking: true } }, reason: 'r' }).revision, 2);
  assert.equal(flagged(g.ref), 1);
}, { global: true }));

test('M7: supersededBy goes through parseRef; a global ref is VALIDATION, not NOT_FOUND', () => withProject((ctx) => {
  const a = createRecord(ctx, { category: 'lesson', title: 'Close ports in teardown', summary: 's' });
  const b = createRecord(ctx, { category: 'lesson', title: 'Scheduler drops the first job', summary: 'Jobs vanish' });
  createRecord(ctx, { category: 'lesson', title: 'Scheduler drops the first job', summary: 'Jobs vanish' }, 'global');
  assert.throws(() => updateRecord(ctx, { ref: a.ref, expectedRevision: 1, patch: { supersededBy: `global:${b.ref}` }, reason: 'r' }),
    (e: unknown) => e instanceof EkbError && e.code === 'VALIDATION' && /must be a project ref/.test(e.message));
  updateRecord(ctx, { ref: a.ref, expectedRevision: 1, patch: { supersededBy: ` ${b.ref}` }, reason: 'r' });
  assert.equal(getEntry(ctx.project!.db, a.ref)!.supersededBy, getEntry(ctx.project!.db, b.ref)!.id);
}, { global: true }));

// 0.2.4: a decision the owner already made is recorded in one call (spec 2026-12-13-proposed-records-design).
const adr = { category: 'decision', title: 'Keep the import limit at three', summary: 'Owner 2026-12-12: keep it' };

test('create with transitionTo records and transitions in one call, keeping revision 1 at the initial status', () => withProject((ctx) => {
  const r = createRecord(ctx, { ...adr, transitionTo: 'accepted', reason: 'owner 2026-12-12: "keep the 3"' });
  assert.deepEqual([r.created, r.status, r.revision], [true, 'accepted', 2]);
  assert.equal(r.warning, undefined);
  const full = getRecord(ctx, { ref: r.ref, history: true }) as { revisions: { revision: number; status: string }[] };
  assert.deepEqual(full.revisions.map((x) => [x.revision, x.status]), [[1, 'proposed'], [2, 'accepted']]);
}));

test('create with an illegal transitionTo or without a reason creates nothing', () => withProject((ctx) => {
  assert.throws(() => createRecord(ctx, { ...adr, transitionTo: 'superseded', reason: 'r' }), code('INVALID_TRANSITION'));
  assert.throws(() => createRecord(ctx, { ...adr, transitionTo: 'accepted' }), code('VALIDATION'));
  assert.equal(getEntry(ctx.project!.db, 'ADR-1'), null);
}));

test('a source_key replay with transitionTo returns the existing record unchanged', () => withProject((ctx) => {
  const a = createRecord(ctx, { ...adr, sourceKey: 'k1' });
  const b = createRecord(ctx, { ...adr, sourceKey: 'k1', transitionTo: 'accepted', reason: 'r' });
  assert.deepEqual([b.created, b.ref, b.status], [false, a.ref, 'proposed']);
}));

test('create and update warn when they leave a record proposed without the awaiting-owner tag', () => withProject((ctx) => {
  const a = createRecord(ctx, adr);
  assert.match(a.warning ?? '', new RegExp(`${a.ref}.*awaiting-owner`, 's'));
  const t = createRecord(ctx, { ...adr, title: 'Waiting for the owner on purpose', tags: ['awaiting-owner'] });
  assert.equal(t.warning, undefined);
  const u = updateRecord(ctx, { ref: a.ref, expectedRevision: 1, patch: { summary: 'still open' }, reason: 'edit' });
  assert.match(u.warning ?? '', /awaiting-owner/);
  const v = updateRecord(ctx, { ref: a.ref, expectedRevision: u.revision, patch: {}, transitionTo: 'accepted', reason: 'owner said yes' });
  assert.equal(v.warning, undefined);
  assert.equal(createRecord(ctx, ki).warning, undefined); // a known issue starts open, not proposed
}));
