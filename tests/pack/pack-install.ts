// Not matched by the `npm test` glob: needs the npm cache or the network for the two runtime dependencies.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { before, after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { withContext } from '../../src/services/context.ts';
import { VERSION } from '../../src/version.ts';
import { activePrecondition, fileCheck } from '../services/precondition-helpers.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const WIN = process.platform === 'win32';
let tmp = '';
let prefix = '';
let pkg = '';
let env: Record<string, string> = {};

function run(cmd: string, args: string[], opts: { cwd?: string; input?: string } = {}) {
  const r = spawnSync(cmd, args, { cwd: opts.cwd ?? tmp, env, input: opts.input, encoding: 'utf8', shell: WIN });
  return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}
const shim = (name: string) => path.join(prefix, WIN ? '' : 'bin', name);

before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ekb-pack-')));
  prefix = path.join(tmp, 'prefix');
  env = { ...process.env, EKB_HOME: path.join(tmp, 'home'), CLAUDE_CONFIG_DIR: path.join(tmp, 'claude') } as Record<string, string>;
  // The precondition below is written from this process: the same temporary profile.
  process.env.EKB_HOME = env.EKB_HOME;
  process.env.CLAUDE_CONFIG_DIR = env.CLAUDE_CONFIG_DIR;
  // A strict computer (ruling S1: the user settings hold EKB's deny rules), so the installed guard runs.
  fs.mkdirSync(env.CLAUDE_CONFIG_DIR!, { recursive: true });
  fs.writeFileSync(path.join(env.CLAUDE_CONFIG_DIR!, 'settings.json'), JSON.stringify({ permissions: { deny: ['Bash(ekb review)'] } }));
  const packed = run('npm', ['pack', '--pack-destination', tmp, '--json'], { cwd: ROOT });
  assert.equal(packed.code, 0, packed.stderr);
  const tgz = path.join(tmp, (JSON.parse(packed.stdout) as { filename: string }[])[0]!.filename);
  const inst = run('npm', ['install', '-g', '--prefix', prefix, tgz]);
  assert.equal(inst.code, 0, inst.stderr);
  pkg = path.join(prefix, WIN ? '' : 'lib', 'node_modules', 'ekb');
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('the tarball holds JavaScript only (R-21)', () => {
  // README.md is the user manual (owner 2026-12-07): it ships in the package for whoever installs it.
  for (const f of ['dist/cli/main.js', 'dist/mcp/main.js', 'migrations/001_init.sql', 'README.md']) assert.ok(fs.existsSync(path.join(pkg, f)), f);
  for (const d of ['src', 'tests']) assert.ok(!fs.existsSync(path.join(pkg, d)), d);
  assert.ok(fs.realpathSync(pkg).startsWith(tmp));
});

test('ekb runs when installed (R-21)', () => {
  const ekb = shim('ekb');
  assert.equal(run(ekb, ['--version']).stdout.trim(), VERSION);
  const proj = path.join(tmp, 'proj');
  fs.mkdirSync(proj);
  assert.equal(run('git', ['init', '-q'], { cwd: proj }).code, 0);
  const init = run(ekb, ['init', '--json'], { cwd: proj });
  assert.equal(init.code, 0, init.stderr);
  const h = run(ekb, ['health', '--json'], { cwd: proj });
  assert.equal((JSON.parse(h.stdout) as { db: { ok: boolean } }).db.ok, true);
});

test('the installed guard blocks and passes (spec 12)', () => {
  const payload = (command: string) => JSON.stringify({
    hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, tool_use_id: 'toolu_1', cwd: tmp,
  });
  const ekb = shim('ekb');
  const main = path.join(pkg, 'dist', 'cli', 'main.js');
  assert.equal(run(ekb, ['hook', 'pre-tool-use'], { input: payload('ekb review RISK-1') }).code, 2);
  assert.equal(run(ekb, ['hook', 'pre-tool-use'], { input: payload(`node ${main} review RISK-1`) }).code, 2);
  const ok = run(ekb, ['hook', 'pre-tool-use'], { input: payload('ls') });
  assert.equal(ok.code, 0);
  assert.equal(ok.stdout, '');
});

test('the installed hooks answer (spec 10.2)', () => {
  const ekb = shim('ekb');
  for (const ev of ['post-tool-use', 'subagent-start']) {
    const r = run(ekb, ['hook', ev], { input: '{}' });
    assert.deepEqual([r.code, r.stdout], [0, ''], `${ev}: ${r.stderr}`);
  }
  const proj = path.join(tmp, 'gated');
  fs.mkdirSync(proj);
  assert.equal(run('git', ['init', '-q'], { cwd: proj }).code, 0);
  assert.equal(run(ekb, ['init'], { cwd: proj }).code, 0);
  const marker = path.join(proj, '.ekb', 'project.json');
  fs.writeFileSync(marker, JSON.stringify({ ...JSON.parse(fs.readFileSync(marker, 'utf8')), gate: { unit: 'npm run test:unit' } }));
  withContext(proj, 'mcp', (ctx) => activePrecondition(ctx, 'worker stopped', { test_suite: 'unit', blocking: true, check: fileCheck('worker.pid') }));
  const r = run(ekb, ['hook', 'pre-tool-use'], { input: JSON.stringify({ cwd: proj, session_id: 's1', tool_name: 'Bash',
    tool_input: { command: 'npm run test:unit' } }) });
  assert.equal(r.code, 0, r.stderr);
  const h = JSON.parse(r.stdout).hookSpecificOutput;
  assert.deepEqual([h.hookEventName, h.permissionDecision], ['PreToolUse', 'deny']);
});

test('ekb-mcp answers when installed (R-21)', async () => {
  assert.ok(fs.existsSync(shim(WIN ? 'ekb-mcp.cmd' : 'ekb-mcp')));
  const client = new Client({ name: 'pack-test', version: '0.0.0' });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [path.join(pkg, 'dist', 'mcp', 'main.js')], env, stderr: 'ignore',
    }));
    assert.equal((await client.listTools()).tools.length, 15);
  } finally { await client.close(); }
});

test('the tarball holds the skill and setup installs it (owner decision 1)', () => {
  const packaged = path.join(pkg, 'skill', 'ekb-integrate', 'SKILL.md');
  assert.ok(fs.existsSync(packaged));
  assert.ok(!fs.existsSync(path.join(pkg, 'deployable')));
  const r = run(shim('ekb'), ['setup', '--skip', 'mcp', '--apply']);
  assert.equal(r.code, 0, r.stderr);
  const installed = path.join(env.CLAUDE_CONFIG_DIR!, 'skills', 'ekb-integrate', 'SKILL.md');
  assert.deepEqual(fs.readFileSync(installed), fs.readFileSync(packaged));
});
