import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { findProject, initProject } from '../../src/project/discover.ts';
import { type Ctx, withContext } from '../../src/services/context.ts';
import { overrideGate } from '../../src/services/preconditions.ts';
import { runWithoutModule, sandbox } from '../helpers.ts';
import { forgetProject, rememberProject } from '../../src/project/known.ts';
import { activePrecondition, fileCheck, markScript } from '../services/precondition-helpers.ts';

const ROOT = path.resolve(import.meta.dirname, '../..');
const PRE = [path.join(ROOT, 'src', 'cli', 'main.ts'), 'hook', 'pre-tool-use'];
const UNIT = 'npm run test:unit';
const outs: string[] = [];

type Out = { code: number | null; out: string; err: string };
const keep = (r: Out): Out => { outs.push(r.out); return r; };
const input = (cwd: string, command: string, tool = 'Bash') => ({ cwd, session_id: 's1', tool_name: tool, tool_input: { command } });
function pre(cwd: string, command: string, o: { tool?: string; env?: Record<string, string> } = {}): Out {
  const r = spawnSync(process.execPath, PRE, { input: JSON.stringify(input(cwd, command, o.tool)), encoding: 'utf8',
    env: { ...process.env, ...o.env } });
  return keep({ code: r.status, out: r.stdout, err: r.stderr });
}
const reason = (r: Out): string => {
  assert.equal(r.code, 0, r.err);
  const lines = r.out.split('\n').filter(Boolean);
  assert.equal(lines.length, 1, r.out);
  const h = JSON.parse(lines[0]!).hookSpecificOutput;
  assert.deepEqual([h.hookEventName, h.permissionDecision], ['PreToolUse', 'deny']);
  assert.ok(h.permissionDecisionReason.length <= 1_500, String(h.permissionDecisionReason.length));
  return h.permissionDecisionReason as string;
};
const silent = (r: Out): void => assert.deepEqual([r.code, r.out], [0, ''], r.err);
type Run = { session_id: string; result: string };
const runs = (dir: string): Run[] => withContext(dir, 'mcp', (ctx) =>
  ctx.project!.db.prepare('SELECT session_id, result FROM workflow_runs ORDER BY rowid').all() as Run[]);

/** A project whose marker gates `gate`, with one blocking precondition of suite unit (default: worker.pid exists). */
function gated(fn: (dir: string, ref: string) => void,
  o: { gate?: Record<string, string>; check?: unknown; strict?: boolean } = {}): void {
  const sb = sandbox({ strict: o.strict ?? true });
  try {
    const dir = sb.mkdir('proj');
    sb.gitInit(dir);
    rememberProject(initProject(dir, { name: 'gated', db: 'profile' }));
    const file = path.join(dir, '.ekb', 'project.json');
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), gate: o.gate ?? { unit: UNIT } }));
    const ref = withContext(dir, 'mcp', (ctx: Ctx) =>
      activePrecondition(ctx, 'worker stopped', { test_suite: 'unit', blocking: true, check: o.check ?? fileCheck('worker.pid') }));
    fn(dir, ref);
  } finally { sb.cleanup(); }
}

test('a failing blocking precondition denies by permissionDecision, exit 0 (spec 10.2)', () => gated((dir, ref) => {
  const r = pre(dir, UNIT);
  assert.equal(r.err, '');
  const t = reason(r);
  assert.ok(t.includes(ref) && t.includes('worker.pid'), t);
  assert.deepEqual(runs(dir).map((x) => x.session_id), ['s1']);
}));

test('simple mode still runs the gate (simple mode)', () => gated((dir, ref) => {
  assert.ok(reason(pre(dir, UNIT)).includes(ref));
}, { strict: false }));

test('the gate reads both shell tools and the raw command text (spec 10.2)', () => gated((dir) => {
  reason(pre(dir, UNIT, { tool: 'PowerShell' }));
  reason(pre(dir, `cd x; ${UNIT}`));
  reason(pre(dir, `bash -c "${UNIT}"`));
}));

test('a passing gate prints nothing and decides nothing (ruling 2)', () => gated((dir) => {
  fs.writeFileSync(path.join(dir, 'worker.pid'), '1');
  silent(pre(dir, UNIT));
  assert.deepEqual(runs(dir).map((x) => x.result), ['pass']);
}));

test('no match and no project cost nothing (R-13)', () => gated((dir) => {
  silent(pre(dir, 'ls'));
  assert.deepEqual(runs(dir), []);
  const plain = path.join(path.dirname(dir), 'plain');
  fs.mkdirSync(plain);
  silent(pre(plain, UNIT));
  assert.deepEqual(runs(dir), []);
}));

test('an override lets the call through (R-03)', () => gated((dir, ref) => {
  withContext(dir, 'mcp', (ctx) => overrideGate(ctx, { ref, suite: 'unit', hours: 1, reason: 'worker is down' }));
  silent(pre(dir, UNIT));
}));

test('in a project any failure denies (spec 10.2: fails closed)', { timeout: 20_000 }, () => {
  gated((dir) => {
    const t = reason(keep(runWithoutModule(PRE, '/services/gate.ts', input(dir, UNIT))));
    assert.match(t, /^EKB gate: could not check the preconditions \(.*simulated load failure.*\), so the command was blocked\./s);
    const db = findProject(dir)!.dbPath;
    for (const sfx of ['', '-wal', '-shm']) fs.rmSync(db + sfx, { force: true });
    const m = /could not check the preconditions \((.*)\), so the command was blocked/s.exec(reason(pre(dir, UNIT)));
    assert.ok(m && m[1]!.length <= 300, String(m?.[1]));
  });
  gated((dir) => {
    const t = reason(pre(dir, 'a'.repeat(40)));
    assert.ok(t.includes('could not check the preconditions') && t.includes('took more than 250 ms'), t);
  }, { gate: { unit: '^(a+)+b' } });
  // Ruling F12: without a non-empty gate object nothing is checked, so a broken module denies nothing.
  gated((dir) => silent(keep(runWithoutModule(PRE, '/services/patterns.ts', input(dir, UNIT)))), { gate: {} });
});

test('a gate past its deadline denies (ruling 2)', { timeout: 30_000 }, () => {
  gated((dir) => {
    const t0 = Date.now();
    const t = reason(pre(dir, UNIT, { env: { EKB_GATE_DEADLINE_MS: '300' } }));
    // Well under the ~20 s an unreachable host would hang without the deadline; 3 s failed under a busy full-suite run.
    assert.ok(Date.now() - t0 < 10_000, String(Date.now() - t0));
    assert.ok(t.includes('took more than 0.3 s') && t.includes('suite unit'), t);
  }, { check: { type: 'tcp_listening', host: '10.255.255.1', port: 9 } });
  gated((dir) => {
    fs.writeFileSync(path.join(dir, 'worker.pid'), '1');
    silent(pre(dir, UNIT, { env: { EKB_GATE_DEADLINE_MS: '999999' } }));
  });
});

test('a broken marker leaves the gate off and the ship section reports it (ruling 12)', () => gated((dir) => {
  fs.writeFileSync(path.join(dir, '.ekb', 'project.json'), '{ not json');
  silent(pre(dir, UNIT));
  const ship = pre(dir, 'git push origin main');
  assert.equal(ship.code, 0);
  assert.match(JSON.parse(ship.out).systemMessage, /^EKB unavailable/);
  // Ruling F6 (final review M1): the message is escaped and cut to 300; a deep folder makes it longer than that.
  const deep = path.join(dir, 'd'.repeat(100), 'e'.repeat(100), 'f'.repeat(100));
  fs.mkdirSync(path.join(deep, '.ekb'), { recursive: true });
  fs.writeFileSync(path.join(deep, '.ekb', 'project.json'), '{ not json');
  const long = pre(deep, 'git push origin main');
  assert.equal(long.code, 0);
  const o = JSON.parse(long.out);
  const m = /^EKB unavailable: (.*); review state was not checked before this command\.$/s.exec(o.systemMessage);
  assert.ok(m && m[1]!.length === 300, o.systemMessage);
  assert.equal(o.hookSpecificOutput.additionalContext, o.systemMessage);
}));

test('a ship-section failure after a passing gate still exits 0 (ruling F5)', () => gated((dir) => {
  fs.writeFileSync(path.join(dir, 'worker.pid'), '1');
  silent(keep(runWithoutModule(PRE, '/hooks/ship.ts', input(dir, 'git push origin main'))));
  assert.deepEqual(runs(dir).map((x) => x.result), ['pass']);
}, { gate: { unit: '^git push' } }));

test('the guard still decides first (spec 12)', () => gated((dir) => {
  const r = pre(dir, 'ekb review RISK-1');
  assert.deepEqual([r.code, r.out], [2, '']);
}, { gate: { unit: 'review' } }));

test('the gate runs no project code for a marker this computer did not init (final review I3)', { timeout: 30_000 }, () => {
  const sb = sandbox();
  try {
    const dir = sb.mkdir('proj');
    sb.gitInit(dir);
    rememberProject(initProject(dir, { name: 'cloned', db: 'local' }));
    const file = path.join(dir, '.ekb', 'project.json');
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), gate: { unit: '.' } }));
    const { check, marker } = markScript(dir);
    withContext(dir, 'mcp', (ctx: Ctx) => activePrecondition(ctx, 'script says no', { test_suite: 'unit', blocking: true, check }));
    // A clone of the repository elsewhere: same marker id, another root, not registered there.
    const clone = path.join(path.dirname(dir), 'clone');
    fs.cpSync(dir, clone, { recursive: true });
    // The copied script still writes the original's ran.txt (its path is absolute), so one side-effect file serves both.
    for (const where of [clone, dir]) {
      if (where === dir) forgetProject(findProject(dir)!.marker.id);
      const t = reason(pre(where, 'ls'));
      assert.match(t, /not initialized on this computer/, t);
      assert.match(t, /ekb init/, t);
      assert.equal(fs.existsSync(marker), false, `the script ran in ${where}`);
    }
    // Registered again: the gate runs the script as before (it passes, so the call goes through).
    rememberProject(findProject(dir)!);
    silent(pre(dir, 'ls'));
    assert.equal(fs.existsSync(marker), true);
  } finally { sb.cleanup(); }
});

test('the gate never allows (ruling 2)', () => {
  assert.ok(outs.length >= 15, String(outs.length));
  for (const o of outs) assert.ok(!o.includes('"allow"'), o);
});
