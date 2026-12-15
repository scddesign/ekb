import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openGlobalDb } from '../../src/db/open.ts';
import { initProject } from '../../src/project/discover.ts';
import { listAudit } from '../../src/repo/audit.ts';
import { getEntry } from '../../src/repo/entries.ts';
import { listLinks } from '../../src/repo/links.ts';
import { withTx } from '../../src/repo/tx.ts';
import { type Ctx, withContext } from '../../src/services/context.ts';
import { checkDuplicates } from '../../src/services/dedup.ts';
import { archiveRecord, createRecord, linkRecords, updateRecord } from '../../src/services/records.ts';
import { acceptedScope, type Observation, reassessDue, scopeViolations } from '../../src/services/reassess.ts';
import { EkbError } from '../../src/repo/errors.ts';
import { sandbox } from '../helpers.ts';

function withProject(fn: (ctx: Ctx) => void, opts: { global?: boolean } = {}): void {
  const sb = sandbox();
  try {
    const dir = sb.mkdir('proj');
    sb.gitInit(dir);
    initProject(dir, { name: 'reassess', db: 'profile' });
    if (opts.global) openGlobalDb().close();
    withContext(dir, 'mcp', fn);
  } finally { sb.cleanup(); }
}

const SCOPE = { components: ['api'], paths: ['server/**'], versions: '2.x', reach: { tenant: 'acme', min_level: 3 },
  severity_ceiling: 'high' as const, evidence_fingerprints: ['f1'] };

/** A high risk with ext.scope SCOPE, accepted with a plain update; reviewDue is the acceptance expiry (ruling 4). */
function acceptedRisk(ctx: Ctx, reviewDue?: string, title = 'Shared dev database is reachable'): string {
  const r = createRecord(ctx, { category: 'risk', title, summary: 's', severity: 'high',
    components: ['api'], ext: { likelihood: 2, scope: SCOPE } });
  let rev = 1;
  for (const s of ['under_assessment', 'pending_acceptance']) {
    rev = updateRecord(ctx, { ref: r.ref, expectedRevision: rev, patch: {}, transitionTo: s, reason: `to ${s}` }).revision;
  }
  assert.equal(updateRecord(ctx, { ref: r.ref, expectedRevision: rev, patch: reviewDue ? { reviewDue } : {},
    transitionTo: 'accepted', reason: 'accepted' }).status, 'accepted');
  return r.ref;
}

const inside: Observation = { severity: 'high', components: ['api'], paths: ['server/a.js'], version: '2.4.1',
  reach: { tenant: 'acme', min_level: 3 }, evidenceFingerprints: ['f1'], exploitation: true };

test('scopeViolations each condition (spec 5.3)', () => {
  assert.deepEqual(scopeViolations(SCOPE, inside), []);
  const cases: [Partial<Observation>, string][] = [
    [{ severity: 'critical' }, 'severity'],
    [{ components: ['web'], paths: [] }, 'component'],
    [{ paths: ['client/a.js'] }, 'path'],
    [{ version: '3.1' }, 'version'],
    [{ reach: { tenant: 'other', min_level: 3 } }, 'reach'],
    [{ reach: { tenant: 'acme', min_level: 1 } }, 'reach'],
    [{ evidenceFingerprints: ['f2'], exploitation: true }, 'exploitation'],
  ];
  for (const [o, reason] of cases) assert.deepEqual(scopeViolations(SCOPE, { ...inside, ...o }), [reason], JSON.stringify(o));
  assert.deepEqual(scopeViolations(SCOPE, { ...inside, evidenceFingerprints: ['f2'], exploitation: false }), []);
  assert.deepEqual(scopeViolations(SCOPE, { ...inside, version: '2.0, 2.9' }), []);
  assert.deepEqual(scopeViolations({ ...SCOPE, versions: '1.4, 2.x' }, { ...inside, version: '1.4' }), []);
  assert.deepEqual(scopeViolations({ ...SCOPE, reach: { tenant: '*', min_level: 3 } }, { ...inside, reach: { tenant: 'x' } }), []);
  assert.deepEqual(scopeViolations({}, { ...inside, severity: 'critical', exploitation: false }), []);
  // Paths inside the scope decide over a differently named component; outside paths still reopen.
  assert.deepEqual(scopeViolations(SCOPE, { ...inside, components: ['web'] }), []);
  assert.deepEqual(scopeViolations(SCOPE, { ...inside, components: ['web'], paths: ['client/a.js'] }), ['path']);
  assert.deepEqual(scopeViolations({ components: ['api'] }, { ...inside, components: ['web'], exploitation: false }), ['component']);
});

test('an edit that leaves a linked finding inside the same facts does not reopen a re-accepted risk', () => withProject((ctx) => {
  const db = ctx.project!.db;
  const risk = acceptedRisk(ctx);
  const f = createRecord(ctx, { category: 'security_finding', title: 'Admin panel exposed to tenants', summary: 's',
    severity: 'high', components: ['web'], ext: { related_risk_ref: risk } });
  assert.equal(getEntry(db, risk)!.status, 'reopened');
  let rev = getEntry(db, risk)!.revision;
  for (const s of ['under_assessment', 'pending_acceptance', 'accepted']) {
    rev = updateRecord(ctx, { ref: risk, expectedRevision: rev, patch: {}, transitionTo: s, reason: s }).revision;
  }
  // A status walk and a text edit change nothing the scope check reads.
  let frev = updateRecord(ctx, { ref: f.ref, expectedRevision: 1, patch: {}, transitionTo: 'investigating', reason: 'walk' }).revision;
  frev = updateRecord(ctx, { ref: f.ref, expectedRevision: frev, patch: { summary: 'fixed on dev' }, reason: 'note' }).revision;
  assert.equal(getEntry(db, risk)!.status, 'accepted');
  // A change to a fact the check reads still reopens it.
  updateRecord(ctx, { ref: f.ref, expectedRevision: frev, patch: { severity: 'critical' }, reason: 'worse' });
  assert.equal(getEntry(db, risk)!.status, 'reopened');
}));

test('linking a finding outside scope reopens the accepted risk (spec 5.3)', () => withProject((ctx) => {
  const risk = acceptedRisk(ctx);
  const f = createRecord(ctx, { category: 'security_finding', title: 'SQL injection in the report filter', summary: 's',
    severity: 'critical', components: ['api'], appliesPaths: ['server/report.js'] });
  linkRecords(ctx, { fromRef: f.ref, toRef: risk, type: 'relates_to' });
  const e = getEntry(ctx.project!.db, risk)!;
  assert.equal(e.status, 'reopened');
  const audit = listAudit(ctx.project!.db, e.id);
  const re = audit.find((a) => a.action === 'reassess');
  assert.deepEqual(re?.detail, { ref: risk, from_status: 'accepted', to_status: 'reopened', reasons: ['severity'] });
  assert.equal(audit.filter((a) => a.action === 'update').length >= 1, true);
}));

test('a finding inside scope is linked, not hidden', () => withProject((ctx) => {
  const risk = acceptedRisk(ctx);
  const f = createRecord(ctx, { category: 'security_finding', title: 'Verbose errors on the report endpoint', summary: 's',
    severity: 'medium', components: ['api'], appliesPaths: ['server/report.js'] });
  linkRecords(ctx, { fromRef: risk, toRef: f.ref, type: 'relates_to' });
  const e = getEntry(ctx.project!.db, risk)!;
  assert.equal(e.status, 'accepted');
  assert.equal(listLinks(ctx.project!.db, e.id).length, 1);
  const r = checkDuplicates(ctx, { category: 'security_finding', title: 'Verbose errors on the export endpoint',
    symptomOrEvidence: 'stack traces returned', components: ['api'], files: ['server/export.js'] });
  assert.deepEqual(r.matching_accepted_risks, [{ ref: risk, in_scope: true, reasons: [] }]);
  const out = checkDuplicates(ctx, { category: 'security_finding', title: 'Verbose errors on the export endpoint',
    symptomOrEvidence: 'stack traces returned', components: ['api'], files: ['client/export.js'] });
  assert.deepEqual(out.matching_accepted_risks, [{ ref: risk, in_scope: false, reasons: ['path'] }]);
}));

test('security_finding create with ext.related_risk_ref links and reassesses', () => withProject((ctx) => {
  const risk = acceptedRisk(ctx);
  const f = createRecord(ctx, { category: 'security_finding', title: 'Admin panel exposed to tenants', summary: 's',
    severity: 'high', components: ['web'], ext: { related_risk_ref: risk } });
  const e = getEntry(ctx.project!.db, risk)!;
  assert.equal(e.status, 'reopened');
  const fe = getEntry(ctx.project!.db, f.ref)!;
  assert.deepEqual(listLinks(ctx.project!.db, fe.id).map((l) => [l.direction, l.otherId, l.type]), [['out', e.id, 'relates_to']]);
  assert.deepEqual(listAudit(ctx.project!.db, e.id).find((a) => a.action === 'reassess')?.detail,
    { ref: risk, from_status: 'accepted', to_status: 'reopened', reasons: ['component'] });
}));

test('reassessDue expires a risk whose acceptance expired', () => withProject((ctx) => {
  const db = ctx.project!.db;
  const soon = new Date(Date.now() + 30 * 60_000).toISOString();
  const risk = acceptedRisk(ctx, soon);
  // Relative to now the acceptance expires in 30 minutes: nothing moves.
  assert.deepEqual(withTx(db, () => reassessDue(db, 'system', 'cli')), []);
  assert.equal(getEntry(db, risk)!.status, 'accepted');
  // An hour from now it expired 30 minutes ago.
  const later = new Date(Date.now() + 60 * 60_000).toISOString();
  assert.deepEqual(withTx(db, () => reassessDue(db, 'system', 'cli', later)), [risk]);
  const e = getEntry(db, risk)!;
  assert.equal(e.status, 'expired');
  assert.deepEqual(listAudit(db, e.id).find((a) => a.action === 'reassess')?.detail,
    { ref: risk, from_status: 'accepted', to_status: 'expired', reasons: ['expires_at'] });
}));

test('reassessDue expires an accepted risk whose review_due has passed (ruling 4)', () => withProject((ctx) => {
  const db = ctx.project!.db;
  const day = 86_400_000;
  const iso = (ms: number) => new Date(Date.now() + ms).toISOString();
  const lapsed = acceptedRisk(ctx, iso(-day), 'Lapsed acceptance of the cache');
  const due = acceptedRisk(ctx, iso(day), 'Running acceptance of the queue');
  const undated = acceptedRisk(ctx, undefined, 'Undated acceptance of the mailer');
  const pending = createRecord(ctx, { category: 'risk', title: 'Pending risk with a passed date', summary: 's' });
  let rev = 1;
  for (const s of ['under_assessment', 'pending_acceptance']) {
    rev = updateRecord(ctx, { ref: pending.ref, expectedRevision: rev, patch: {}, transitionTo: s, reason: s }).revision;
  }
  updateRecord(ctx, { ref: pending.ref, expectedRevision: rev, patch: { reviewDue: iso(-day) }, reason: 'date' });
  assert.deepEqual(withTx(db, () => reassessDue(db, 'system', 'cli')), [lapsed]);
  assert.deepEqual([lapsed, due, undated, pending.ref].map((r) => getEntry(db, r)!.status),
    ['expired', 'accepted', 'accepted', 'pending_acceptance']);
}));

test("acceptedScope is the accepted risk's own ext.scope (ruling 5)", () => withProject((ctx) => {
  const db = ctx.project!.db;
  const risk = acceptedRisk(ctx);
  assert.deepEqual(acceptedScope(db, getEntry(db, risk)!.id), SCOPE);
  const m = createRecord(ctx, { category: 'risk', title: 'Mitigated risk with a scope', summary: 's', ext: { scope: SCOPE } });
  let rev = 1;
  for (const s of ['under_assessment', 'mitigation_planned', 'mitigated']) {
    rev = updateRecord(ctx, { ref: m.ref, expectedRevision: rev, patch: {}, transitionTo: s, reason: s }).revision;
  }
  assert.equal(acceptedScope(db, getEntry(db, m.ref)!.id), null);
}));

/** A medium finding inside SCOPE, linked to the risk; the risk stays accepted. */
function linkedInside(ctx: Ctx, risk: string, ext: Record<string, unknown> = {}): { ref: string; revision: number } {
  const f = createRecord(ctx, { category: 'security_finding', title: 'Verbose errors on the report endpoint', summary: 's',
    severity: 'medium', components: ['api'], appliesPaths: ['server/report.js'], ext });
  linkRecords(ctx, { fromRef: f.ref, toRef: risk, type: 'relates_to' });
  assert.equal(getEntry(ctx.project!.db, risk)!.status, 'accepted');
  return { ref: f.ref, revision: getEntry(ctx.project!.db, f.ref)!.revision };
}

const reassessed = (ctx: Ctx, risk: string) => {
  const e = getEntry(ctx.project!.db, risk)!;
  return [e.status, (listAudit(ctx.project!.db, e.id).find((a) => a.action === 'reassess')?.detail as { reasons?: string[] })?.reasons];
};

test('T4e: raising a linked finding to critical reopens the risk', () => withProject((ctx) => {
  const risk = acceptedRisk(ctx);
  const f = linkedInside(ctx, risk);
  updateRecord(ctx, { ref: f.ref, expectedRevision: f.revision, patch: { severity: 'critical' }, reason: 'worse than thought' });
  assert.deepEqual(reassessed(ctx, risk), ['reopened', ['severity']]);
}));

test('T4e: adding exploitation evidence with a new fingerprint reopens the risk', () => withProject((ctx) => {
  const risk = acceptedRisk(ctx);
  const f = linkedInside(ctx, risk);
  updateRecord(ctx, { ref: f.ref, expectedRevision: f.revision,
    patch: { evidence: [{ kind: 'exploitation', fingerprint: 'f9', summary: 'seen in the wild' }] }, reason: 'exploited' });
  assert.deepEqual(reassessed(ctx, risk), ['reopened', ['exploitation']]);
}));

test('T4a: exploitation evidence without a fingerprint counts as unknown', () => {
  assert.deepEqual(scopeViolations(SCOPE, { ...inside, evidenceFingerprints: [] }), ['exploitation']);
  assert.deepEqual(scopeViolations(SCOPE, { ...inside, evidenceFingerprints: [], exploitation: false }), []);
});

test('T4b: a security_finding with a wider reach reopens the risk', () => withProject((ctx) => {
  const risk = acceptedRisk(ctx);
  const f = createRecord(ctx, { category: 'security_finding', title: 'Cross-tenant read on reports', summary: 's',
    severity: 'medium', components: ['api'], ext: { reach: { tenant: 'other', min_level: 3 } } });
  linkRecords(ctx, { fromRef: f.ref, toRef: risk, type: 'relates_to' });
  assert.deepEqual(reassessed(ctx, risk), ['reopened', ['reach']]);
}));

test('T4c: an accepted risk without a frozen scope uses ext.scope', () => withProject((ctx) => {
  const risk = acceptedRisk(ctx);
  const f = createRecord(ctx, { category: 'security_finding', title: 'SQL injection in the report filter', summary: 's',
    severity: 'critical', components: ['api'] });
  linkRecords(ctx, { fromRef: f.ref, toRef: risk, type: 'relates_to' });
  assert.deepEqual(reassessed(ctx, risk), ['reopened', ['severity']]);
}));

test('T4c: a mitigated risk with no frozen scope reopens on any linked finding', () => withProject((ctx) => {
  const r = createRecord(ctx, { category: 'risk', title: 'Shared dev database is reachable', summary: 's', severity: 'high',
    components: ['api'], ext: { likelihood: 2, scope: SCOPE } });
  let rev = 1;
  for (const s of ['under_assessment', 'mitigation_planned', 'mitigated']) {
    rev = updateRecord(ctx, { ref: r.ref, expectedRevision: rev, patch: {}, transitionTo: s, reason: `to ${s}` }).revision;
  }
  const f = createRecord(ctx, { category: 'security_finding', title: 'Verbose errors on the report endpoint', summary: 's',
    severity: 'low', components: ['api'] });
  linkRecords(ctx, { fromRef: f.ref, toRef: r.ref, type: 'relates_to' });
  assert.deepEqual(reassessed(ctx, r.ref), ['reopened', ['no_frozen_scope']]);
}));

test('T4d/T4g: a project entry cannot link to a global risk of any status', () => withProject((ctx) => {
  const g = createRecord(ctx, { category: 'risk', title: 'Shared cache poisoning', summary: 's' }, 'global');
  assert.equal(getEntry(ctx.global!, g.ref)!.status, 'identified');
  const std = createRecord(ctx, { category: 'standard', title: 'Use UTC timestamps', summary: 's' }, 'global');
  const f = createRecord(ctx, { category: 'security_finding', title: 'Cache key collision', summary: 's' });
  assert.throws(() => linkRecords(ctx, { fromRef: f.ref, toRef: `global:${g.ref}`, type: 'relates_to' }),
    (e: unknown) => e instanceof EkbError && e.code === 'VALIDATION'
      && e.hint === 'record the finding in the global database, or link it to a project risk');
  assert.deepEqual(linkRecords(ctx, { fromRef: f.ref, toRef: `global:${std.ref}`, type: 'relates_to' }), { ok: true });
}, { global: true }));

test('T4h: an archived risk is not reassessed', () => withProject((ctx) => {
  const r = createRecord(ctx, { category: 'risk', title: 'Shared dev database is reachable', summary: 's', severity: 'high',
    components: ['api'], ext: { likelihood: 2, scope: SCOPE } });
  let rev = 1;
  for (const s of ['under_assessment', 'mitigation_planned', 'mitigated']) {
    rev = updateRecord(ctx, { ref: r.ref, expectedRevision: rev, patch: {}, transitionTo: s, reason: `to ${s}` }).revision;
  }
  archiveRecord(ctx, { ref: r.ref, expectedRevision: rev, reason: 'retired' });
  const f = createRecord(ctx, { category: 'security_finding', title: 'Verbose errors on the report endpoint', summary: 's',
    severity: 'critical', components: ['web'] });
  linkRecords(ctx, { fromRef: f.ref, toRef: r.ref, type: 'relates_to' });
  assert.deepEqual(reassessed(ctx, r.ref), ['mitigated', undefined]);
}));

test('I2 (spec 5.3): a project risk cannot link to a global finding, either direction refused', () => withProject((ctx) => {
  const risk = acceptedRisk(ctx);
  const g = createRecord(ctx, { category: 'security_finding', title: 'Shared cache poisoning', summary: 's', severity: 'critical' }, 'global');
  const std = createRecord(ctx, { category: 'standard', title: 'Use UTC timestamps', summary: 's' }, 'global');
  for (const toRef of [`global:${g.ref}`, `global:${std.ref}`]) {
    assert.throws(() => linkRecords(ctx, { fromRef: risk, toRef, type: 'relates_to' }),
      (e: unknown) => e instanceof EkbError && e.code === 'VALIDATION'
        && e.hint === 'record the finding in the global database, or link it to a project risk', toRef);
  }
  assert.equal(getEntry(ctx.project!.db, risk)!.status, 'accepted');
  assert.equal(listLinks(ctx.project!.db, getEntry(ctx.project!.db, risk)!.id).length, 0);
}, { global: true }));

test('I3 (spec 5.3): exploitation evidence added to the accepted risk itself reopens it', () => withProject((ctx) => {
  const risk = acceptedRisk(ctx);
  const rev = getEntry(ctx.project!.db, risk)!.revision;
  updateRecord(ctx, { ref: risk, expectedRevision: rev,
    patch: { evidence: [{ kind: 'exploitation', fingerprint: 'f9', summary: 'seen in the wild' }] }, reason: 'incident' });
  assert.deepEqual(reassessed(ctx, risk), ['reopened', ['exploitation']]);
}));

test('I3: known-fingerprint exploitation evidence on the risk itself stays inside the scope', () => withProject((ctx) => {
  const risk = acceptedRisk(ctx);
  const rev = getEntry(ctx.project!.db, risk)!.revision;
  updateRecord(ctx, { ref: risk, expectedRevision: rev,
    patch: { evidence: [{ kind: 'exploitation', fingerprint: 'f1', summary: 'the accepted case' }] }, reason: 'note' });
  assert.deepEqual(reassessed(ctx, risk), ['accepted', undefined]);
}));

test('M1: reassessment matches scope paths case-insensitively (ruling T6d)', () => withProject((ctx) => {
  const risk = acceptedRisk(ctx);
  const f = createRecord(ctx, { category: 'security_finding', title: 'Verbose errors on the report endpoint', summary: 's',
    severity: 'medium', components: ['api'], appliesPaths: ['Server/Report.js'] });
  linkRecords(ctx, { fromRef: f.ref, toRef: risk, type: 'relates_to' });
  assert.deepEqual(reassessed(ctx, risk), ['accepted', undefined]);
}));

test('M1: ekb_check files are normalized to the project root and matched case-insensitively', () => withProject((ctx) => {
  const risk = acceptedRisk(ctx);
  const check = (files: string[]) => checkDuplicates(ctx, { category: 'security_finding', title: 'Verbose errors on the export endpoint',
    symptomOrEvidence: 'stack traces returned', files }).matching_accepted_risks;
  const want = [{ ref: risk, in_scope: true, reasons: [] }];
  assert.deepEqual(check([`${ctx.project!.loc.root}/server/export.js`]), want);
  assert.deepEqual(check(['Server/Export.js']), want);
  assert.throws(() => check(['../outside.js']), (e: unknown) => e instanceof EkbError && e.code === 'VALIDATION');
}));
