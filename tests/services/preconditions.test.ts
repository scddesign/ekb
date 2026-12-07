import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { openDb } from '../../src/db/open.ts';
import { getEntry } from '../../src/repo/entries.ts';
import type { Ctx } from '../../src/services/context.ts';
import { listPreconditions, overrideGate, recordRun, suiteForCommand } from '../../src/services/preconditions.ts';
import { archiveRecord, createRecord } from '../../src/services/records.ts';
import { git } from '../helpers.ts';
import { activePrecondition, fileCheck, markScript, sleepScript, withProject } from './precondition-helpers.ts';

test('suiteForCommand returns the first matching gate key and skips an invalid regex', () => {
  const marker = { id: 'x-aaaaaa', name: 'x', db: 'profile' as const, gate: { bad: '(', unit: 'test:unit', all: 'test' } };
  assert.equal(suiteForCommand(marker, 'npm run test:unit'), 'unit');
  assert.equal(suiteForCommand(marker, 'npm test'), 'all');
  assert.equal(suiteForCommand(marker, 'ls'), null);
  assert.equal(suiteForCommand({ ...marker, gate: undefined }, 'npm test'), null);
});

test('listPreconditions resolves the suite from the command and returns only its active preconditions', () => withProject(async (ctx) => {
  const unit = activePrecondition(ctx, 'unit db up', { test_suite: 'unit', blocking: true, check: fileCheck('a.txt') });
  activePrecondition(ctx, 'e2e browser', { test_suite: 'e2e', blocking: true, check: fileCheck('b.txt') });
  createRecord(ctx, { category: 'test_precondition', title: 'unit but proposed', summary: 's', ext: { test_suite: 'unit' } });
  const gone = activePrecondition(ctx, 'unit archived', { test_suite: 'unit', blocking: false });
  archiveRecord(ctx, { ref: gone, expectedRevision: rev(ctx, gone), reason: 'gone' });

  const r = await listPreconditions(ctx, { command: 'npm run test:unit' });
  assert.equal(r.suite, 'unit');
  assert.deepEqual(r.preconditions, [{ ref: unit, title: 'unit db up', blocking: true, check: fileCheck('a.txt') }]);
  assert.equal((await listPreconditions(ctx, { suite: 'e2e' })).preconditions.length, 1);
  assert.deepEqual(await listPreconditions(ctx, { command: 'ls -la' }), { suite: null, preconditions: [] });
  const all = await listPreconditions(ctx, {});
  assert.equal(all.suite, null);
  assert.equal(all.preconditions.length, 2);
}));

test('listPreconditions with files keeps unscoped and case-insensitively matching preconditions', () => withProject(async (ctx) => {
  const free = activePrecondition(ctx, 'unscoped one', { test_suite: 'unit' });
  const src = activePrecondition(ctx, 'src scoped', { test_suite: 'unit' }, ['src/**']);
  activePrecondition(ctx, 'docs scoped', { test_suite: 'unit' }, ['docs/**']);
  const r = await listPreconditions(ctx, { suite: 'unit', files: ['SRC/App.ts'] });
  assert.deepEqual(r.preconditions.map((p) => p.ref), [free, src]);
}));

test('listPreconditions evaluates only when asked', () => withProject(async (ctx, root) => {
  const marker = path.join(root, 'ran.txt');
  const src = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');\n`;
  fs.mkdirSync(path.join(root, 'scripts', 'tools'), { recursive: true });
  fs.writeFileSync(path.join(root, 'scripts', 'tools', 'mark.cjs'), src);
  fs.writeFileSync(path.join(root, 'here.txt'), 'x');
  const sha256 = crypto.createHash('sha256').update(src).digest('hex');
  const s = activePrecondition(ctx, 'runs a script', { test_suite: 'unit', blocking: false,
    check: { type: 'script', path: 'scripts/tools/mark.cjs', args: [], sha256 } });
  const h = activePrecondition(ctx, 'file here', { test_suite: 'unit', blocking: true, check: fileCheck('here.txt') });
  const m = activePrecondition(ctx, 'file missing', { test_suite: 'unit', blocking: true, check: fileCheck('nope.txt') });
  const n = activePrecondition(ctx, 'no check', { test_suite: 'unit', blocking: false });

  const off = await listPreconditions(ctx, { suite: 'unit' });
  assert.ok(off.preconditions.every((p) => !('pass' in p) && !('detail' in p)));
  assert.equal(fs.existsSync(marker), false);

  const on = await listPreconditions(ctx, { suite: 'unit', evaluate: true });
  assert.equal(on.preconditions.length, 4);
  const by = Object.fromEntries(on.preconditions.map((p) => [p.ref, p]));
  assert.equal(by[s]!.pass, true);
  assert.equal(fs.existsSync(marker), true);
  assert.equal(by[h]!.pass, true);
  assert.equal(by[m]!.pass, false);
  assert.equal(typeof by[m]!.detail, 'string');
  assert.ok(!('pass' in by[n]!));
}));

const rev = (ctx: Ctx, ref: string): number => getEntry(ctx.project!.db, ref)!.revision;

test('recordRun writes a workflow_runs row with git branch and commit, and one audit row', () => withProject(async (ctx, root) => {
  const pc = activePrecondition(ctx, 'unit db up', { test_suite: 'unit' });
  const { runId } = recordRun(ctx, { kind: 'test', suite: 'unit', command: 'npm run test:unit', result: 'fail',
    failureClass: 'environment', summary: 'db\u0007 was down', relatedRefs: [pc] });
  const row = ctx.project!.db.prepare('SELECT * FROM workflow_runs WHERE id = ?').get(runId) as Record<string, unknown> | undefined;
  assert.ok(row, 'run row written');
  assert.equal(row.kind, 'test');
  assert.equal(row.suite, 'unit');
  assert.equal(row.command, 'npm run test:unit');
  assert.equal(row.result, 'fail');
  assert.equal(row.failure_class, 'environment');
  assert.equal(row.summary, 'db was down');
  assert.equal(row.git_branch, 'feature/x');
  assert.equal(row.git_commit, git(root, 'rev-parse', 'HEAD').trim());
  assert.equal(row.precondition_results, '[]');
  assert.match(row.started_at as string, /Z$/);
  assert.match(row.finished_at as string, /Z$/);
  const audit = ctx.project!.db.prepare("SELECT detail FROM audit_events WHERE action = 'run'").all() as { detail: string }[];
  assert.equal(audit.length, 1);
  assert.deepEqual(JSON.parse(audit[0]!.detail), { run_id: runId, kind: 'test', result: 'fail', related_refs: [pc] });
}));

test('recordRun outside git stores null branch and commit', () => withProject(async (ctx) => {
  const { runId } = recordRun(ctx, { kind: 'build', result: 'pass', summary: 'ok' });
  const row = ctx.project!.db.prepare('SELECT git_branch, git_commit FROM workflow_runs WHERE id = ?').get(runId) as Record<string, unknown>;
  assert.deepEqual({ ...row }, { git_branch: null, git_commit: null });
}, { git: false }));

test('recordRun validates kind, result and failure_class, refs and secrets before writing', () => withProject(async (ctx) => {
  const code = (fn: () => unknown): string => {
    try { fn(); } catch (e) { return (e as { code: string }).code; }
    return 'no error';
  };
  const base = { kind: 'test', result: 'fail', summary: 's' };
  assert.equal(code(() => recordRun(ctx, { ...base, failureClass: 'cosmic_rays' })), 'VALIDATION');
  assert.equal(code(() => recordRun(ctx, { ...base, kind: 'deploy' })), 'VALIDATION');
  assert.equal(code(() => recordRun(ctx, { ...base, result: 'maybe' })), 'VALIDATION');
  assert.equal(code(() => recordRun(ctx, { ...base, summary: 'x'.repeat(601) })), 'VALIDATION');
  assert.equal(code(() => recordRun(ctx, { ...base, command: 'mysql password=hunter2' })), 'VALIDATION');
  assert.equal(code(() => recordRun(ctx, { ...base, suite: 'password=hunter2' })), 'VALIDATION');
  assert.equal(code(() => recordRun(ctx, { ...base, relatedRefs: ['KI-999'] })), 'NOT_FOUND');
  const n = ctx.project!.db.prepare('SELECT count(*) AS n FROM workflow_runs').get() as { n: number };
  assert.equal(n.n, 0);
}));

const codeOf = (c: string, msg?: RegExp) => (e: unknown) =>
  (e as { code?: string }).code === c && (!msg || msg.test((e as Error).message));

const evalOne = async (ctx: Ctx, ref: string) =>
  (await listPreconditions(ctx, { suite: 'unit', evaluate: true })).preconditions.find((p) => p.ref === ref)!;

test('a script check runs with no approval (design)', () => withProject(async (ctx, root) => {
  const { check, marker } = markScript(root);
  const ref = activePrecondition(ctx, 'unreviewed script', { test_suite: 'unit', check });
  const p = await evalOne(ctx, ref);
  assert.deepEqual({ pass: p.pass, detail: p.detail }, { pass: true, detail: 'exit 0' });
  assert.equal(fs.existsSync(marker), true);
}));

test('a script whose sha256 does not match still fails', () => withProject(async (ctx, root) => {
  const { check, marker } = markScript(root);
  const ref = activePrecondition(ctx, 'tampered script', { test_suite: 'unit', check: { ...check, sha256: 'f'.repeat(64) } });
  const p = await evalOne(ctx, ref);
  assert.deepEqual({ pass: p.pass, detail: p.detail }, { pass: false, detail: 'sha256 mismatch' });
  assert.equal(fs.existsSync(marker), false);
}));

const overrides = (ctx: Ctx) => (ctx.project!.db.prepare("SELECT channel, entry_id, detail FROM audit_events WHERE action = 'gate_override'")
  .all() as { channel: string; entry_id: string; detail: string }[]).map((r) => ({ ...r, detail: JSON.parse(r.detail) as unknown }));

test('a gate override is a recorded action that flags the precondition (design, ruling 3)', () => withProject(async (ctx) => {
  const ref = activePrecondition(ctx, 'worker online', { test_suite: 'unit', blocking: true, check: fileCheck('worker.pid') });
  const db = openDb(ctx.project!.loc.dbPath);
  try {
    db.prepare(`UPDATE entries SET reviewed_revision = revision, reviewed_by = 'owner', reviewed_at = '2026-12-01T00:00:00.000Z',
      review_note = 'checked' WHERE ref = ?`).run(ref);
  } finally { db.close(); }
  const before = getEntry(ctx.project!.db, ref)!;
  assert.deepEqual([before.reviewRequired, before.reviewedBy], [0, 'owner']);
  const now = '2026-12-05T10:00:00.000Z';
  const reason = 'worker is down for maintenance';
  const out = overrideGate(ctx, { ref, suite: 'unit', hours: 4, reason }, now);
  const until = '2026-12-05T14:00:00.000Z';
  assert.deepEqual(out, { ref, suite: 'unit', until });
  assert.deepEqual(overrides(ctx), [{ channel: 'mcp', entry_id: before.id, detail: { ref, suite: 'unit', until, reason } }]);
  const after = getEntry(ctx.project!.db, ref)!;
  assert.equal(after.revision, before.revision);
  assert.equal(after.contentSha, before.contentSha);
  assert.equal(after.reviewRequired, 1);
  assert.equal(after.reviewedBy, null);
  assert.equal(after.reviewedRevision, null);
  assert.equal(after.reviewedAt, null);
  assert.equal(after.reviewNote, null);
  assert.equal((ctx.project!.db.prepare('SELECT count(*) AS n FROM approvals').get() as { n: number }).n, 0);
}));

test('a gate override is refused outside its bounds (R-03)', () => withProject(async (ctx) => {
  const ref = activePrecondition(ctx, 'worker online', { test_suite: 'unit', blocking: true });
  const loose = activePrecondition(ctx, 'cache warm', { test_suite: 'unit', blocking: false });
  const e2e = activePrecondition(ctx, 'browser seeded', { test_suite: 'e2e', blocking: true });
  const ok = { ref, suite: 'unit', hours: 4, reason: 'worker is down' };
  for (const bad of [{ ...ok, hours: 0 }, { ...ok, hours: 25 }, { ...ok, ref: loose }, { ...ok, ref: e2e }, { ...ok, ref: 'global:PC-1' }]) {
    assert.throws(() => overrideGate(ctx, bad), codeOf('VALIDATION'), JSON.stringify(bad));
  }
  assert.deepEqual(overrides(ctx), []);
  assert.equal(getEntry(ctx.project!.db, ref)!.reviewRequired, 0);
}));

test('a gate override with an unparseable now is VALIDATION and writes nothing', () => withProject(async (ctx) => {
  const ref = activePrecondition(ctx, 'worker online', { test_suite: 'unit', blocking: true });
  const ok = { ref, suite: 'unit', hours: 4, reason: 'worker is down' };
  for (const now of ['not a date', '+275760-09-13T00:00:00.000Z']) {
    assert.throws(() => overrideGate(ctx, ok, now), codeOf('VALIDATION'), now);
  }
  assert.deepEqual(overrides(ctx), []);
  assert.equal(getEntry(ctx.project!.db, ref)!.reviewRequired, 0);
}));

test('I1: files [] does not filter, and more than 200 files is VALIDATION (spec 8, ruling T6e)', () => withProject(async (ctx) => {
  const free = activePrecondition(ctx, 'unscoped one', { test_suite: 'unit' });
  const src = activePrecondition(ctx, 'src scoped', { test_suite: 'unit' }, ['src/**']);
  const r = await listPreconditions(ctx, { suite: 'unit', files: [] });
  assert.deepEqual(r.preconditions.map((p) => p.ref), [free, src]);
  await assert.rejects(listPreconditions(ctx, { suite: 'unit', files: Array.from({ length: 201 }, (_, i) => `f${i}.ts`) }),
    codeOf('VALIDATION'));
}));

test('M2: a named suite includes preconditions with no test_suite', () => withProject(async (ctx) => {
  const any = activePrecondition(ctx, 'no suite named', { blocking: true });
  const unit = activePrecondition(ctx, 'unit only', { test_suite: 'unit' });
  activePrecondition(ctx, 'e2e only', { test_suite: 'e2e' });
  assert.deepEqual((await listPreconditions(ctx, { suite: 'unit' })).preconditions.map((p) => p.ref), [any, unit]);
  assert.deepEqual((await listPreconditions(ctx, { command: 'npm run test:unit' })).preconditions.map((p) => p.ref), [any, unit]);
}));

test('M7: related_refs go through parseRef; a global ref is VALIDATION, not NOT_FOUND', () => withProject(async (ctx) => {
  const { ref } = createRecord(ctx, { category: 'known_issue', title: 'Flaky port binding', summary: 's' });
  assert.throws(() => recordRun(ctx, { kind: 'test', result: 'fail', summary: 's', relatedRefs: ['global:KI-1'] }),
    codeOf('VALIDATION', /must be a project ref/));
  assert.ok(recordRun(ctx, { kind: 'test', result: 'fail', summary: 's', relatedRefs: [` ${ref}`] }).runId);
}));

test('listPreconditions evaluates in parallel', () => withProject(async (ctx, root) => {
  const check = sleepScript(root, 1500);
  for (const t of ['a', 'b', 'c']) activePrecondition(ctx, 'sleeper ' + t, { test_suite: 'unit', blocking: false, check });
  const t0 = Date.now();
  const r = await listPreconditions(ctx, { suite: 'unit', evaluate: true });
  assert.ok(r.preconditions.every((p) => p.pass === true), JSON.stringify(r.preconditions));
  assert.ok(Date.now() - t0 < 3000, 'took ' + (Date.now() - t0));
}));
