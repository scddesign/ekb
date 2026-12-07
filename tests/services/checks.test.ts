import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { type Check, evaluateCheck, LIMITS, POWERSHELL } from '../../src/services/checks.ts';
import { git, sandbox } from '../helpers.ts';

/** A temporary git repo on branch feature/x, under the temporary EKB_HOME. */
async function inRepo(fn: (root: string) => Promise<void>): Promise<void> {
  const sb = sandbox();
  try {
    const root = sb.mkdir('profile/repo');
    sb.gitInit(root);
    git(root, 'checkout', '-q', '-b', 'feature/x');
    await fn(root);
  } finally { sb.cleanup(); }
}

function withEnv(name: string, value: string | undefined, fn: () => Promise<void>): Promise<void> {
  const prev = process.env[name];
  if (value === undefined) delete process.env[name]; else process.env[name] = value;
  return fn().finally(() => { if (prev === undefined) delete process.env[name]; else process.env[name] = prev; });
}

function writeScript(root: string, name: string, src: string): string {
  const dir = path.join(root, 'scripts', 'tools');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), src);
  return crypto.createHash('sha256').update(src).digest('hex');
}

const ev = (root: string, c: Record<string, unknown>, limits?: typeof LIMITS) => evaluateCheck(root, c as Check, limits);

test('env_equals reads process.env and never echoes the value', () => inRepo((root) =>
  withEnv('EKB_T_EQ', 'secret-ish', async () => {
    assert.equal((await ev(root, { type: 'env_equals', var: 'EKB_T_EQ', value: 'secret-ish' })).pass, true);
    const r = await ev(root, { type: 'env_equals', var: 'EKB_T_EQ', value: 'other' });
    assert.equal(r.pass, false);
    assert.match(r.detail, /EKB_T_EQ/);
    assert.ok(!r.detail.includes('secret-ish'));
  })));

test('env_equals overlays envFile on process.env; a missing envFile fails clearly', () => inRepo((root) =>
  withEnv('EKB_T_FILE', 'from-process', async () => {
    fs.writeFileSync(path.join(root, '.env.test'), 'EKB_T_FILE=from-file\n');
    assert.equal((await ev(root, { type: 'env_equals', var: 'EKB_T_FILE', value: 'from-file', envFile: '.env.test' })).pass, true);
    assert.equal((await ev(root, { type: 'env_equals', var: 'EKB_T_FILE', value: 'from-process', envFile: '.env.test' })).pass, false);
    assert.equal((await ev(root, { type: 'env_equals', var: 'EKB_T_FILE', value: 'from-process' })).pass, true);
    assert.deepEqual(await ev(root, { type: 'env_equals', var: 'EKB_T_FILE', value: 'x', envFile: 'missing.env' }),
      { pass: false, detail: 'env file not found: missing.env' });
  })));

test('env_absent passes when unset and fails when envFile sets it', () => inRepo((root) =>
  withEnv('EKB_T_ABS', undefined, async () => {
    assert.equal((await ev(root, { type: 'env_absent', var: 'EKB_T_ABS' })).pass, true);
    fs.writeFileSync(path.join(root, '.env'), 'EKB_T_ABS=1\n');
    assert.equal((await ev(root, { type: 'env_absent', var: 'EKB_T_ABS', envFile: '.env' })).pass, false);
  })));

test('env_matches tests the regex and never echoes the value', () => inRepo((root) =>
  withEnv('EKB_T_RE', '10.0.0.103', async () => {
    assert.equal((await ev(root, { type: 'env_matches', var: 'EKB_T_RE', regex: '^10\\.0\\.0\\.103$' })).pass, true);
    const r = await ev(root, { type: 'env_matches', var: 'EKB_T_RE', regex: '^192\\.' });
    assert.equal(r.pass, false);
    assert.ok(!r.detail.includes('10.0.0.103'));
  })));

test('tcp_listening passes against a listening server', () => inRepo(async (root) => {
  const srv = net.createServer();
  await new Promise<void>((res) => srv.listen(0, '127.0.0.1', res));
  try {
    const port = (srv.address() as net.AddressInfo).port;
    assert.equal((await ev(root, { type: 'tcp_listening', host: '127.0.0.1', port })).pass, true);
    assert.equal((await ev(root, { type: 'tcp_closed', host: '127.0.0.1', port })).pass, false);
  } finally { await new Promise((res) => srv.close(res)); }
}));

test('tcp_closed passes on a closed port', () => inRepo(async (root) => {
  const srv = net.createServer();
  await new Promise<void>((res) => srv.listen(0, '127.0.0.1', res));
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise((res) => srv.close(res));
  assert.equal((await ev(root, { type: 'tcp_closed', host: '127.0.0.1', port })).pass, true);
  assert.equal((await ev(root, { type: 'tcp_listening', host: '127.0.0.1', port })).pass, false);
}));

test('tcp checks refuse a public host at evaluation time', () => inRepo(async (root) => {
  const r = await ev(root, { type: 'tcp_listening', host: '8.8.8.8', port: 53 });
  assert.equal(r.pass, false);
  assert.match(r.detail, /loopback or private/);
}));

test('file_exists: true and false, and a path outside the root fails', () => inRepo(async (root) => {
  fs.writeFileSync(path.join(root, 'present.txt'), 'x');
  assert.equal((await ev(root, { type: 'file_exists', path: 'present.txt' })).pass, true);
  assert.equal((await ev(root, { type: 'file_exists', path: 'absent.txt' })).pass, false);
  assert.equal((await ev(root, { type: 'file_exists', path: '../profile' })).pass, false);
}));

test('git_branch_matches matches ^feature/ on feature/x', () => inRepo(async (root) => {
  assert.equal((await ev(root, { type: 'git_branch_matches', regex: '^feature/' })).pass, true);
  assert.equal((await ev(root, { type: 'git_branch_matches', regex: '^main$' })).pass, false);
}));

test('process_absent passes for a process that is not running, fails for node', () => inRepo(async (root) => {
  assert.equal((await ev(root, { type: 'process_absent', image: 'definitely-not-running-ekb.exe' })).pass, true);
  assert.equal((await ev(root, { type: 'process_absent', image: path.basename(process.execPath) })).pass, false);
}));

test('script with the right sha256 and exit 0 passes', () => inRepo(async (root) => {
  const sha = writeScript(root, 'ok.mjs', 'if (process.argv[2] !== "a b") process.exit(5);\n');
  assert.deepEqual(await ev(root, { type: 'script', path: 'scripts/tools/ok.mjs', args: ['a b'], sha256: sha }),
    { pass: true, detail: 'exit 0' });
}));

test('script exiting 3 fails', () => inRepo(async (root) => {
  const sha = writeScript(root, 'three.js', 'process.exit(3);\n');
  assert.deepEqual(await ev(root, { type: 'script', path: 'scripts/tools/three.js', args: [], sha256: sha }),
    { pass: false, detail: 'exit 3' });
}));

test('script with a wrong sha256 fails and never runs', () => inRepo(async (root) => {
  const marker = path.join(root, 'ran.txt');
  writeScript(root, 'mark.cjs', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');\n`);
  assert.deepEqual(await ev(root, { type: 'script', path: 'scripts/tools/mark.cjs', args: [], sha256: '0'.repeat(64) }),
    { pass: false, detail: 'sha256 mismatch' });
  assert.equal(fs.existsSync(marker), false);
}));

test('script outside scripts/tools/ fails without running', () => inRepo(async (root) => {
  const src = 'process.exit(0);\n';
  fs.writeFileSync(path.join(root, 'evil.js'), src);
  const sha = crypto.createHash('sha256').update(src).digest('hex');
  for (const p of ['evil.js', 'scripts/tools/../../evil.js']) {
    const r = await ev(root, { type: 'script', path: p, args: [], sha256: sha });
    assert.equal(r.pass, false);
    assert.match(r.detail, /scripts\/tools\//);
  }
}));

const FAST = { ...LIMITS, scriptMs: 1000, killGraceMs: 300 };

test('a hung script is stopped at the limit', { timeout: 10_000 }, () => inRepo(async (root) => {
  const sha = writeScript(root, 'hang.mjs', 'setInterval(() => {}, 1000);\n');
  const t = Date.now();
  assert.deepEqual(await ev(root, { type: 'script', path: 'scripts/tools/hang.mjs', args: [], sha256: sha }, FAST),
    { pass: false, detail: 'timeout' });
  assert.ok(Date.now() - t < 3000);
}));

test('a script that ignores SIGTERM is killed (SIGKILL fallback)', { timeout: 10_000, skip: process.platform === 'win32' }, () => inRepo(async (root) => {
  const pidFile = path.join(root, 'pid.txt');
  const sha = writeScript(root, 'stubborn.cjs',
    `process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);\n`);
  assert.deepEqual(await ev(root, { type: 'script', path: 'scripts/tools/stubborn.cjs', args: [], sha256: sha }, FAST),
    { pass: false, detail: 'timeout' });
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  await new Promise((r) => setTimeout(r, 200));
  assert.throws(() => process.kill(pid, 0), (e: unknown) => (e as { code?: string }).code === 'ESRCH');
}));

test('a timed-out script takes its whole process tree with it', { timeout: 40_000 }, () => inRepo(async (root) => {
  const pidFile = path.join(root, 'grandchild.txt');
  const sha = writeScript(root, 'parent.cjs',
    `const c = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); setInterval(() => {}, 1000);
`);
  assert.deepEqual(await ev(root, { type: 'script', path: 'scripts/tools/parent.cjs', args: [], sha256: sha }, FAST),
    { pass: false, detail: 'timeout' });
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  let gone = false;
  for (let i = 0; i < 100 && !gone; i++) {
    try { process.kill(pid, 0); await new Promise((r) => setTimeout(r, 200)); } catch { gone = true; }
  }
  assert.ok(gone, 'grandchild ' + pid + ' is still running');
}));

test('process_absent runs PowerShell by absolute path, never a name the project folder could shadow', () => {
  assert.ok(path.win32.isAbsolute(POWERSHELL()), POWERSHELL());
  assert.match(POWERSHELL(), /System32.WindowsPowerShell.v1.0.powershell.exe$/i);
});

test('env_matches with a catastrophic regex fails with regex timeout', { timeout: 5000 }, () => inRepo((root) =>
  withEnv('EKB_T_CAT', 'a'.repeat(40) + '!', async () => {
    assert.deepEqual(await ev(root, { type: 'env_matches', var: 'EKB_T_CAT', regex: '^(a+)+b' }), { pass: false, detail: 'regex timeout' });
  })));

test('a process lookup that hangs fails with timeout', () => inRepo(async (root) => {
  assert.deepEqual(await ev(root, { type: 'process_absent', image: 'node.exe' }, { ...LIMITS, execMs: 1 }), { pass: false, detail: 'timeout' });
}));

test('evaluateCheck never throws on an unknown type', () => inRepo(async (root) => {
  assert.deepEqual(await ev(root, { type: 'rm_rf' }), { pass: false, detail: 'unknown check type: rm_rf' });
}));

/** A directory outside the repo (a sibling of EKB_HOME), linked into the repo at rel with a junction. */
function linkOutside(root: string, rel: string): string {
  const out = path.join(path.dirname(path.dirname(root)), 'outside');
  fs.mkdirSync(out, { recursive: true });
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.symlinkSync(out, path.join(root, rel), 'junction');
  return out;
}

test('script output and args never reach detail (fix 1)', () => inRepo(async (root) => {
  const sha = writeScript(root, 'leak.mjs', 'process.stderr.write("SECRET_VALUE " + process.argv[2]); process.stdout.write("SECRET_VALUE"); process.exit(2);\n');
  const r = await ev(root, { type: 'script', path: 'scripts/tools/leak.mjs', args: ['SECRET_VALUE'], sha256: sha });
  assert.deepEqual(r, { pass: false, detail: 'exit 2' });
}));

test('a chatty script that writes more than the default buffer still passes (fix 5)', () => inRepo(async (root) => {
  const sha = writeScript(root, 'chatty.mjs', 'process.stdout.write("x".repeat(4 * 1024 * 1024));\n');
  assert.deepEqual(await ev(root, { type: 'script', path: 'scripts/tools/chatty.mjs', args: [], sha256: sha }), { pass: true, detail: 'exit 0' });
}));

test('script args such as --require go to the script, not to node (fix 5)', () => inRepo(async (root) => {
  const sha = writeScript(root, 'argv.mjs', 'process.exit(process.argv[2] === "--require" && process.argv[3] === "x" ? 0 : 5);\n');
  assert.deepEqual(await ev(root, { type: 'script', path: 'scripts/tools/argv.mjs', args: ['--require', 'x'], sha256: sha }),
    { pass: true, detail: 'exit 0' });
}));

test('a junctioned scripts/tools pointing outside the repo is refused and not run (fix 5)', () => inRepo(async (root) => {
  const out = linkOutside(root, 'scripts/tools');
  const marker = path.join(root, 'ran.txt');
  const src = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');\n`;
  fs.writeFileSync(path.join(out, 'mark.cjs'), src);
  const sha256 = crypto.createHash('sha256').update(src).digest('hex');
  assert.deepEqual(await ev(root, { type: 'script', path: 'scripts/tools/mark.cjs', args: [], sha256 }),
    { pass: false, detail: 'script must be under scripts/tools/' });
  assert.equal(fs.existsSync(marker), false);
}));

test('file_exists and envFile through a junction outside the repo escape (fix 4)', () => inRepo(async (root) => {
  const out = linkOutside(root, 'linked');
  fs.writeFileSync(path.join(out, 'secret.env'), 'EKB_T_ESC=1\n');
  const escape = { pass: false, detail: 'path escapes the project' };
  assert.deepEqual(await ev(root, { type: 'file_exists', path: 'linked/secret.env' }), escape);
  assert.deepEqual(await ev(root, { type: 'env_absent', var: 'EKB_T_ESC', envFile: 'linked/secret.env' }), escape);
}));

test('tcp to a non-routable private address times out after 1 s (fix 5)', () => inRepo(async (root) => {
  for (const type of ['tcp_listening', 'tcp_closed']) {
    assert.deepEqual(await ev(root, { type, host: '10.255.255.1', port: 81 }), { pass: false, detail: 'timeout' });
  }
}));

test('a script that writes SECRET_VALUE to stderr and is killed reports only exit or signal (fix 1)', () => inRepo(async (root) => {
  const sha = writeScript(root, 'killed.mjs', 'process.stderr.write("SECRET_VALUE"); process.kill(process.pid, "SIGKILL");\n');
  const r = await ev(root, { type: 'script', path: 'scripts/tools/killed.mjs', args: ['SECRET_VALUE'], sha256: sha });
  assert.equal(r.pass, false);
  assert.match(r.detail, /^(exit \d+|signal SIGKILL)$/);
  assert.ok(!r.detail.includes('SECRET_VALUE'));
}));
