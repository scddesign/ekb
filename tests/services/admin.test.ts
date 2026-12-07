import assert from 'node:assert/strict';
import { test } from 'node:test';
import { initProject } from '../../src/project/discover.ts';
import { getEntry } from '../../src/repo/entries.ts';
import { EkbError } from '../../src/repo/errors.ts';
import { addComponent, reviewDue } from '../../src/services/admin.ts';
import { type Ctx, withContext } from '../../src/services/context.ts';
import { createRecord, patchFromWire, updateRecord } from '../../src/services/records.ts';
import { sandbox } from '../helpers.ts';

function withProject(fn: (ctx: Ctx) => void): void {
  const sb = sandbox();
  try {
    const dir = sb.mkdir('proj');
    sb.gitInit(dir);
    initProject(dir, { name: 'adm', db: 'profile' });
    withContext(dir, 'cli', fn);
  } finally { sb.cleanup(); }
}

const code = (c: string) => (e: unknown) => e instanceof EkbError && e.code === c;
const risk = (ctx: Ctx, extra: Record<string, unknown> = {}) =>
  createRecord(ctx, { category: 'risk', title: 'Shared dev database', summary: 's', severity: 'high', ext: { likelihood: 2 }, ...extra });

test('addComponent upserts by key, audits once per call, and validates', () => withProject((ctx) => {
  const db = ctx.project!.db;
  assert.deepEqual(addComponent(ctx, { key: 'api', pathGlobs: ['server/**'] }),
    { key: 'api', name: 'api', path_globs: ['server/**'], created: true });
  assert.deepEqual(addComponent(ctx, { key: 'api', name: 'API', pathGlobs: ['srv/**'] }),
    { key: 'api', name: 'API', path_globs: ['srv/**'], created: false });
  assert.deepEqual(db.prepare('SELECT key, name, path_globs FROM components').all().map((r) => ({ ...r })),
    [{ key: 'api', name: 'API', path_globs: '["srv/**"]' }]);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM audit_events WHERE action = 'component' AND channel = 'cli'").get() as { n: number }).n, 2);
  for (const bad of [{ key: 'Bad Key' }, { key: 'x', pathGlobs: ['../x'] }, { key: 'x', pathGlobs: ['a/../b'] },
    { key: 'x', pathGlobs: ['/abs'] }, { key: 'x', pathGlobs: ['C:\\abs'] }, { key: 'x', pathGlobs: Array(51).fill('a') },
    { key: 'x', pathGlobs: ['a'.repeat(261)] }]) {
    assert.throws(() => addComponent(ctx, bad), code('VALIDATION'));
  }
}));

test('review_due is written and cleared through the update patch (OD-2)', () => withProject((ctx) => {
  const r = risk(ctx);
  updateRecord(ctx, { ref: r.ref, expectedRevision: 1, patch: { reviewDue: '2027-01-01' }, reason: 'schedule' });
  assert.equal(getEntry(ctx.project!.db, r.ref)!.reviewDue, '2027-01-01T00:00:00.000Z');
  updateRecord(ctx, { ref: r.ref, expectedRevision: 2, patch: { reviewDue: null }, reason: 'clear' });
  assert.equal(getEntry(ctx.project!.db, r.ref)!.reviewDue, null);
  assert.throws(() => updateRecord(ctx, { ref: r.ref, expectedRevision: 3, patch: { reviewDue: 'soon' }, reason: 'x' }), code('VALIDATION'));
  assert.deepEqual(patchFromWire({ review_due: '2027-01-01', applies_paths: ['a'], superseded_by: 'X-1' }),
    { reviewDue: '2027-01-01', appliesPaths: ['a'], supersededBy: 'X-1' });
}));

test('reviewDue lists risks whose review date has passed, and only those', () => withProject((ctx) => {
  const past = risk(ctx);
  const tomorrow = risk(ctx, { title: 'Another risk' });
  const issue = createRecord(ctx, { category: 'known_issue', title: 'Old issue', summary: 's' });
  const iso = (ms: number) => new Date(Date.now() + ms).toISOString();
  updateRecord(ctx, { ref: past.ref, expectedRevision: 1, patch: { reviewDue: iso(-86_400_000) }, reason: 'r' });
  updateRecord(ctx, { ref: tomorrow.ref, expectedRevision: 1, patch: { reviewDue: iso(86_400_000) }, reason: 'r' });
  updateRecord(ctx, { ref: issue.ref, expectedRevision: 1, patch: { reviewDue: iso(-365 * 86_400_000) }, reason: 'r' });
  const r = reviewDue(ctx);
  assert.deepEqual(r.items.map((i) => [i.ref, i.reason]), [[past.ref, 'due']]);
  assert.deepEqual(r.expired_now, []);
}));

test('reviewDue expires a lapsed acceptance and lists it once (spec 5.3, 9.2)', () => withProject((ctx) => {
  const r = risk(ctx);
  let rev = 1;
  for (const s of ['under_assessment', 'pending_acceptance']) {
    rev = updateRecord(ctx, { ref: r.ref, expectedRevision: rev, patch: {}, transitionTo: s, reason: s }).revision;
  }
  updateRecord(ctx, { ref: r.ref, expectedRevision: rev, patch: { reviewDue: '2020-01-01T00:00:00.000Z' }, transitionTo: 'accepted',
    reason: 'accepted' });
  const first = reviewDue(ctx);
  assert.deepEqual(first.expired_now, [r.ref]);
  assert.deepEqual(first.items.map((i) => [i.ref, i.status, i.reason]), [[r.ref, 'expired', 'expired']]);
  assert.equal(getEntry(ctx.project!.db, r.ref)!.status, 'expired');
  assert.deepEqual(reviewDue(ctx).expired_now, []);
  assert.equal((ctx.project!.db.prepare("SELECT channel FROM audit_events WHERE action = 'reassess'").get() as { channel: string }).channel, 'cli');
}));

test('review_due is set and cleared on an approved entry, and so is its title', () => withProject((ctx) => {
  const l = createRecord(ctx, { category: 'lesson', title: 'Close sockets on exit', summary: 's' });
  let rev = updateRecord(ctx, { ref: l.ref, expectedRevision: 1, patch: { epistemic: 'approved' }, reason: 'approved' }).revision;
  rev = updateRecord(ctx, { ref: l.ref, expectedRevision: rev, patch: { reviewDue: '2027-01-01' }, reason: 'schedule' }).revision;
  assert.equal(getEntry(ctx.project!.db, l.ref)!.reviewDue, '2027-01-01T00:00:00.000Z');
  rev = updateRecord(ctx, { ref: l.ref, expectedRevision: rev, patch: { reviewDue: null }, reason: 'clear' }).revision;
  assert.equal(getEntry(ctx.project!.db, l.ref)!.reviewDue, null);
  assert.equal(updateRecord(ctx, { ref: l.ref, expectedRevision: rev, patch: { title: 'Another title here' }, reason: 'x' }).revision,
    rev + 1);
  assert.equal(getEntry(ctx.project!.db, l.ref)!.title, 'Another title here');
}));
