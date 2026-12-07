import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { getEntry } from '../../src/repo/entries.ts';
import { type Ctx, withContext } from '../../src/services/context.ts';
import { recordReceipt } from '../../src/services/receipts.ts';
import { activePrecondition, fileCheck, GATE, withProject } from '../services/precondition-helpers.ts';
import { sandbox } from '../helpers.ts';
import { cli, fakeIo } from './helpers.ts';

/** withProject keeps an mcp context open; the CLI runs beside it, as an owner's shell would. */
const blocking = (ctx: Ctx, title: string, p: string): string =>
  activePrecondition(ctx, title, { test_suite: 'unit', blocking: true, check: fileCheck(p) });

test('gate test exits 2 when blocked and 0 when it passes or matches nothing (spec 9.2)', () => withProject(async (ctx, root) => {
  const ref = blocking(ctx, 'worker started', 'worker.pid');
  const io = fakeIo({ cwd: root });
  const blocked = await cli(io, 'gate', 'test', '--command', GATE.unit);
  assert.equal(blocked.code, 2, blocked.stderr);
  assert.ok(blocked.stdout.includes(ref), blocked.stdout);
  assert.ok(blocked.stdout.startsWith('EKB gate: suite unit is blocked'), blocked.stdout);
  const j = await cli(io, 'gate', 'test', '--command', GATE.unit, '--session', 's1', '--json');
  assert.equal(j.code, 2);
  assert.equal(j.json().decision, 'blocked');
  assert.equal(j.json().suite, 'unit');
  assert.match(j.json().run_id, /^[0-9A-Z]{26}$/);

  fs.writeFileSync(path.join(root, 'worker.pid'), '1');
  const pass = await cli(io, 'gate', 'test', '--command', GATE.unit);
  assert.equal(pass.code, 0, pass.stderr);
  assert.equal(pass.stdout, `pass  unit\npass  ${ref}  worker.pid exists\n`);
  assert.equal((await cli(io, 'gate', 'test', '--command', GATE.unit, '--json')).json().decision, 'pass');

  const none = await cli(io, 'gate', 'test', '--command', 'git status');
  assert.equal(none.code, 0);
  assert.equal(none.stdout, 'no gate matches this command\n');
  assert.deepEqual((await cli(io, 'gate', 'test', '--command', 'git status', '--json')).json(),
    { suite: null, decision: 'none', items: [], run_id: null });
  assert.equal((await cli(io, 'gate', 'test')).code, 1, 'a missing --command is VALIDATION');
}));

test('gate test fails closed for a runner (ruling F13: 3 for a missing database, 1 outside a project)', async () => {
  await withProject(async (ctx, root) => {
    blocking(ctx, 'worker started', 'worker.pid');
    const db = ctx.project!.loc.dbPath;
    ctx.project!.db.close();
    for (const f of [db, `${db}-wal`, `${db}-shm`]) fs.rmSync(f, { force: true });
    const r = await cli(fakeIo({ cwd: root }), 'gate', 'test', '--command', GATE.unit, '--json');
    assert.equal(r.code, 3, r.stdout);
    assert.equal(r.json().error.code, 'DB_UNAVAILABLE');
  });
  const sb = sandbox();
  try {
    const dir = sb.mkdir('plain');
    const r = await cli(fakeIo({ cwd: dir }), 'gate', 'test', '--command', GATE.unit, '--json');
    assert.equal(r.code, 1);
    assert.equal(r.json().error.code, 'PROJECT_NOT_INITIALIZED');
  } finally { sb.cleanup(); }
});

type AuditRow = { actor: string; channel: string; detail: string };
const overrides = (root: string): AuditRow[] => withContext(root, 'cli', (c) =>
  c.project!.db.prepare(`SELECT actor, channel, detail FROM audit_events WHERE action = 'gate_override' ORDER BY id`).all() as AuditRow[]);

test('the owner\'s override is recorded on the cli channel and the gate honours it (ruling 5)', () => withProject(async (ctx, root) => {
  const ref = blocking(ctx, 'worker started', 'worker.pid');
  const io = fakeIo({ cwd: root });
  assert.equal((await cli(io, 'gate', 'test', '--command', GATE.unit)).code, 2);
  const o = await cli(io, 'gate', 'override', ref, '--suite', 'unit', '--hours', '1', '--reason', 'worker down');
  assert.equal(o.code, 0, o.stderr);
  assert.match(o.stdout, new RegExp(`^overridden  ${ref}  unit  until \\d{4}-\\d{2}-\\d{2}T[\\d:.]+Z\\n$`));
  const t = await cli(io, 'gate', 'test', '--command', GATE.unit);
  assert.equal(t.code, 0, t.stdout);
  assert.match(t.stdout, new RegExp(`^overridden  ${ref}  overridden until `, 'm'));
  const [row, ...rest] = overrides(root);
  assert.deepEqual(rest, []);
  assert.equal(row!.channel, 'cli');
  assert.equal(row!.actor, os.userInfo().username);
  assert.equal(JSON.parse(row!.detail).reason, 'worker down');
  assert.equal(getEntry(ctx.project!.db, ref)!.reviewRequired, 1);
}));

test('gate override refuses what overrideGate refuses (R-03)', () => withProject(async (ctx, root) => {
  const ref = blocking(ctx, 'worker started', 'worker.pid');
  const io = fakeIo({ cwd: root });
  const r = await cli(io, 'gate', 'override', ref, '--suite', 'unit', '--hours', '25', '--reason', 'x', '--json');
  assert.equal(r.code, 1);
  assert.equal(r.json().error.code, 'VALIDATION');
  for (const argv of [['--suite', 'unit', '--hours', '1', '--reason', 'x'], [ref, '--hours', '1', '--reason', 'x'],
    [ref, '--suite', 'unit', '--reason', 'x'], [ref, '--suite', 'unit', '--hours', '1'], [ref, '--suite', 'unit', '--hours', 'one', '--reason', 'x']]) {
    const m = await cli(io, 'gate', 'override', ...argv, '--json');
    assert.equal(m.json().error.code, 'VALIDATION', argv.join(' '));
  }
  assert.deepEqual(overrides(root), []);
}));

test('receipt check exits 0 with a receipt and 1 without (spec 9.2)', () => withProject(async (ctx, root) => {
  const io = fakeIo({ cwd: root });
  const none = await cli(io, 'receipt', 'check', '--session', 's1', '--stage', 'implement');
  assert.deepEqual([none.code, none.stdout], [1, 'no receipt: none\n']);

  recordReceipt(ctx, { sessionId: 's1', tool: 'ekb_context', toolInput: { task: 'x', stage: 'implement' },
    toolResponse: { results: [{ scope: 'project', ref: 'KI-1', revision: 1 }] } });
  const ok = await cli(io, 'receipt', 'check', '--session', 's1', '--stage', 'implement');
  assert.equal(ok.code, 0, ok.stderr);
  assert.match(ok.stdout, /^ok {2}ekb_context {2}\S+ {2}KI-1@1\n$/);
  const j = await cli(io, 'receipt', 'check', '--session', 's1', '--stage', 'implement', '--json');
  assert.deepEqual([j.json().ok, j.json().reason], [true, 'ok']);
  assert.equal((await cli(io, 'receipt', 'check', '--session', 's2', '--stage', 'implement')).code, 1);

  const both = await cli(io, 'receipt', 'check', '--session', 's1', '--suite', 'unit', '--stage', 'implement');
  assert.equal(both.code, 1);
  assert.ok(both.stderr.includes('VALIDATION'), both.stderr);
}));
