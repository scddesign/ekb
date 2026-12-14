import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { realIo } from '../../src/cli/io.ts';
import { claudePaths, DENY, entryPoint, HOOK_EVENTS, hooks, isInstalledCopy, MCP_ADD, NOTE, ownHook, PREVIOUS_NOTES, skillPaths, userMcp } from '../../src/install/claude.ts';
import { BEGIN, blockOf, END, prune, withBlock } from '../../src/install/files.ts';
import { globalDbPath } from '../../src/db/paths.ts';
import { readMachineConfig } from '../../src/services/context.ts';
import { health } from '../../src/services/health.ts';
import { sandbox } from '../helpers.ts';
import { cli, fakeIo, phase4a, SKILL_SOURCE, stubPackage } from '../cli/helpers.ts';

const ROOT = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));

// Ruling 9 and ruling 5 (Phase 4b): the 38 deny rules, literally, in order.
const RULES38 = ['Bash', 'PowerShell'].flatMap((t) => [
  'ekb review', 'ekb review *', 'ekb archive *', 'ekb restore *--replace-live*',
  'node *dist/cli/main.js review', 'node *dist/cli/main.js review *', 'node *dist/cli/main.js archive *',
  'node *dist/cli/main.js restore *--replace-live*',
  'node *src/cli/main.ts review', 'node *src/cli/main.ts review *', 'node *src/cli/main.ts archive *',
  'node *src/cli/main.ts restore *--replace-live*',
  'ekb uninstall', 'ekb uninstall *', 'node *dist/cli/main.js uninstall*', 'node *src/cli/main.ts uninstall*',
  'ekb gate override *', 'node *dist/cli/main.js gate override *', 'node *src/cli/main.ts gate override *',
].map((r) => `${t}(${r})`));
// Phase 4a's 32 rules.
const RULES32 = RULES38.filter((r) => !r.includes('gate override'));
// Owner decision 2026-12-08: archive and gate override are no longer owner commands; setup is.
const isRetired = (r: string) => r.includes(' archive *') || r.includes('gate override');
const SETUP_RULES = ['Bash', 'PowerShell'].flatMap((t) => ['ekb setup', 'ekb setup *', 'node *dist/cli/main.js setup*',
  'node *src/cli/main.ts setup*'].map((r) => `${t}(${r})`));
const RULES34 = ['Bash', 'PowerShell'].flatMap((t) => [
  ...RULES38.filter((r) => r.startsWith(`${t}(`) && !isRetired(r)), ...SETUP_RULES.filter((r) => r.startsWith(`${t}(`))]);
// Spec 10.2: the sixteen Phase 3 rules.
const PHASE3_RULES = RULES32.filter((r) => !r.includes('dist/') && !r.includes('uninstall'));
const OTHER_SS = { matcher: 'startup', hooks: [{ type: 'command', command: 'node handover-reminder.js' }] };
const OTHER_PT = { matcher: 'Write', hooks: [{ type: 'command', command: 'node check.js' }] };
// A real EKB checkout, this repository: its package.json is named ekb (final review I1).
const CHECKOUT = ROOT.replaceAll('\\', '/');
const PHASE3 = {
  hooks: {
    SessionStart: [OTHER_SS, {
      matcher: 'startup|clear|resume',
      hooks: [{ type: 'command', command: `node "${CHECKOUT}/src/hooks/session-start.ts"`, timeout: 10, statusMessage: 'Checking EKB reviews...' }],
    }],
    PreToolUse: [{
      matcher: 'Bash|PowerShell',
      hooks: [{ type: 'command', command: `node "${CHECKOUT}/src/hooks/pre-tool-use.ts"`, timeout: 10 }],
    }, OTHER_PT],
  },
  permissions: { allow: ['Bash(ls)'], deny: ['Bash(rm *)', ...PHASE3_RULES], defaultMode: 'auto' },
};

type Env = {
  io: ReturnType<typeof fakeIo>; entry: string; skill: string; cfg: string; db: string; settings: string; claudeMd: string; claudeJson: string;
  read(file: string): any;
};

/** A sandbox with an installed copy (a stub dist/cli/main.js, ruling F1) and PATH set explicitly (F13). */
async function inSetup(fn: (e: Env) => Promise<void>, o: { ekbOnPath?: boolean } = {}): Promise<void> {
  const sb = sandbox({ config: false });
  const prevPath = process.env.PATH;
  try {
    const io = fakeIo({ cwd: sb.mkdir('work') });
    const entry = stubPackage(io);
    const bin = sb.mkdir('bin');
    if (o.ekbOnPath === false) process.env.PATH = bin;
    else {
      fs.writeFileSync(path.join(bin, process.platform === 'win32' ? 'ekb.cmd' : 'ekb'), '');
      process.env.PATH = bin + path.delimiter + prevPath;
    }
    const p = claudePaths();
    await fn({
      io, entry, skill: skillPaths(io.packageRoot).file, cfg: path.join(sb.home, 'config.json'), db: globalDbPath(), ...p,
      read: (file) => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')),
    });
  } finally {
    process.env.PATH = prevPath;
    sb.cleanup();
  }
}

const write = (file: string, data: unknown): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data, null, 2));
};

test('DENY is the 34 rules: review, restore --replace-live, uninstall and setup (owner decision 2026-12-08)', () => {
  assert.deepEqual(DENY, RULES34);
});

test('setup upgrades a 0.1 strict install: archive and gate override rules out, setup rules in (owner decision 2026-12-08)', () => inSetup(async (e) => {
  write(e.settings, { permissions: { deny: ['Bash(rm *)', ...RULES38] } });
  const r = await cli(e.io, 'setup', '--apply', '--strict', 'on');
  assert.equal(r.code, 0, r.stderr);
  const deny: string[] = e.read(e.settings).permissions.deny;
  assert.deepEqual(deny, ['Bash(rm *)', ...RULES38.filter((x) => !isRetired(x)), ...SETUP_RULES]);
  assert.deepEqual([...deny].sort(), ['Bash(rm *)', ...DENY].sort());
  assert.match(r.stdout, /^remove {2}.*settings\.json {2}permissions\.deny: 12 retired rules$/m);
  assert.equal((await cli(e.io, 'setup', '--apply')).stdout, 'nothing to change\n');
}));

test('setup shows each change and makes none without --apply (spec 9.1)', () => inSetup(async (e) => {
  const r = await cli(e.io, 'setup', '--strict', 'on', '--global', 'on');
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stderr, '');
  for (const re of [/^create {2}.*config\.json {2}/m, /^create {2}.*global\.db {2}/m,
    /^add {2}.*settings\.json {2}hooks\.SessionStart: node ".*" hook session-start$/m,
    /^add {2}.*settings\.json {2}hooks\.PreToolUse: node ".*" hook pre-tool-use$/m,
    /^add {2}.*settings\.json {2}hooks\.PostToolUse: node ".*" hook post-tool-use$/m,
    /^add {2}.*settings\.json {2}hooks\.SubagentStart: node ".*" hook subagent-start$/m,
    /^add {2}.*settings\.json {2}hooks\.Stop: node ".*" hook stop$/m,
    /^add {2}.*settings\.json {2}hooks\.SubagentStop: node ".*" hook stop$/m,
    /^add {2}.*settings\.json {2}permissions\.deny: 34 rules$/m, /^add {2}.*CLAUDE\.md {2}/m,
    /^add {2}.*skills[\\/]ekb-integrate[\\/]SKILL\.md {2}the \/ekb-integrate skill$/m,
    /^run {2}claude {2}mcp add --scope user ekb -- ekb-mcp$/m]) assert.match(r.stdout, re);
  assert.match(r.stdout, /\nnot applied: run ekb setup --apply\n$/);
  for (const f of [e.cfg, e.db, e.settings, e.claudeMd, e.skill]) assert.equal(fs.existsSync(f), false, f);
  assert.deepEqual(e.io.calls, []);
}));

test('setup --apply writes what spec 9.1 lists', () => inSetup(async (e) => {
  const r = await cli(e.io, 'setup', '--apply', '--strict', 'on', '--global', 'on');
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /\napplied\n$/);
  assert.deepEqual(e.read(e.cfg), { global: { enabled: true }, backup: { copyTo: null }, strict: true });
  assert.ok(fs.existsSync(e.db));
  const st = e.read(e.settings);
  assert.deepEqual(st.hooks.SessionStart, [hooks(e.entry).SessionStart]);
  assert.deepEqual(st.hooks.PreToolUse, [hooks(e.entry).PreToolUse]);
  assert.equal(hooks(e.entry).PreToolUse.hooks[0]!.command, `node "${e.entry}" hook pre-tool-use`);
  assert.ok(path.isAbsolute(e.entry) && !e.entry.includes('\\'));
  assert.deepEqual(st.permissions.deny, DENY);
  assert.ok(fs.readFileSync(e.claudeMd, 'utf8').includes(`${BEGIN}\n${NOTE}\n${END}\n`));
  assert.deepEqual(e.io.calls, [['claude', ...MCP_ADD]]);
  assert.equal(userMcp(), 'ours');
}));

test('setup --apply writes the six hook groups (spec 10.1, ruling F1)', () => inSetup(async (e) => {
  assert.equal((await cli(e.io, 'setup', '--apply', '--strict', 'on')).code, 0);
  const st = e.read(e.settings);
  assert.deepEqual(Object.keys(st.hooks), [...HOOK_EVENTS]);
  assert.deepEqual(HOOK_EVENTS, ['SessionStart', 'PreToolUse', 'PostToolUse', 'SubagentStart', 'Stop', 'SubagentStop']);
  const cmd = (sub: string) => `node "${e.entry}" hook ${sub}`;
  assert.deepEqual(st.hooks, {
    SessionStart: [{ hooks: [{ type: 'command', command: cmd('session-start'), timeout: 10, statusMessage: 'Checking EKB reviews...' }] }],
    PreToolUse: [{ matcher: 'Bash|PowerShell', hooks: [{ type: 'command', command: cmd('pre-tool-use'), timeout: 30, onFailure: 'block' }] }],
    PostToolUse: [{ matcher: 'mcp__ekb__.*', hooks: [{ type: 'command', command: cmd('post-tool-use'), timeout: 10 }] }],
    SubagentStart: [{ hooks: [{ type: 'command', command: cmd('subagent-start'), timeout: 10 }] }],
    Stop: [{ hooks: [{ type: 'command', command: cmd('stop'), timeout: 10 }] }],
    SubagentStop: [{ hooks: [{ type: 'command', command: cmd('stop'), timeout: 10 }] }],
  });
  for (const ev of HOOK_EVENTS) assert.deepEqual(st.hooks[ev], [hooks(e.entry)[ev]], ev);
}));

test('the PreToolUse group blocks when the hook fails, and only that group (Owner question 1)', () => {
  const h = hooks('C:/x/dist/cli/main.js');
  assert.deepEqual([h.PreToolUse.hooks[0]!.timeout, h.PreToolUse.hooks[0]!.onFailure], [30, 'block']);
  for (const ev of HOOK_EVENTS.filter((x) => x !== 'PreToolUse')) assert.equal('onFailure' in h[ev].hooks[0]!, false, ev);
  for (const ev of ['SessionStart', 'SubagentStart', 'Stop', 'SubagentStop'] as const) assert.equal('matcher' in h[ev], false, ev);
});

const group = (command: string, extra: object = {}) => ({ ...extra, hooks: [{ type: 'command', command, timeout: 10 }] });
/** A package folder holding only a package.json with this name. */
const pkg = (sb: ReturnType<typeof sandbox>, rel: string, name: string): string => {
  const dir = sb.mkdir(rel);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name }));
  return dir;
};

test('EKB hook commands are recognised with either path separator (ruling F2, R-21)', () => {
  const sb = sandbox();
  try {
    testSeparators(pkg(sb, 'elsewhere/node_modules/ekb', 'ekb'));
  } finally {
    sb.cleanup();
  }
});

function testSeparators(real: string): void {
  const entry = 'C:/x/node_modules/ekb/dist/cli/main.js';
  for (const dir of [real.replaceAll('/', '\\'), real.replaceAll('\\', '/')]) {
    const sep = dir.includes('\\') ? '\\' : '/';
    const main = [dir, 'dist', 'cli', 'main.js'].join(sep);
    for (const ev of ['Stop', 'SubagentStop'] as const) assert.equal(ownHook(ev, group(`node "${main}" hook stop`), entry), 'legacy', `${ev} ${dir}`);
    assert.equal(ownHook('PreToolUse', group(`node "${main}" hook pre-tool-use`, { matcher: 'Bash|PowerShell' }), entry), 'legacy', dir);
    assert.equal(ownHook('Stop', group(`node "${main}" hook subagent-start`), entry), 'changed', dir);
    const phase3 = [dir, 'src', 'hooks', 'pre-tool-use.ts'].join(sep);
    assert.equal(ownHook('PreToolUse', group(`node "${phase3}"`, { matcher: 'Bash|PowerShell' }), entry), 'legacy', dir);
  }
  assert.equal(ownHook('Stop', group('node stop.js'), entry), null);
}

test('another package with EKB\'s command shape is not ours (final review I1)', () => {
  const sb = sandbox();
  try {
    const entry = 'C:/x/node_modules/ekb/dist/cli/main.js';
    for (const dir of [pkg(sb, 'tool', 'othertool'), sb.mkdir('nopkg')]) {
      const main = path.join(dir, 'dist', 'cli', 'main.js');
      assert.equal(ownHook('Stop', group(`node "${main}" hook stop`), entry), null, dir);
      assert.equal(ownHook('PreToolUse', group(`node "${main}" hook pre-tool-use`, { matcher: 'Bash|PowerShell' }), entry), null, dir);
      assert.equal(ownHook('PreToolUse', group(`node "${path.join(dir, 'src', 'hooks', 'pre-tool-use.ts')}"`,
        { matcher: 'Bash|PowerShell' }), entry), null, dir);
      const mixed = { matcher: 'Bash|PowerShell', hooks: [{ type: 'command', command: `node "${main}" hook pre-tool-use` },
        { type: 'command', command: 'node check.js' }] };
      assert.equal(ownHook('PreToolUse', mixed, entry), null, dir);
    }
    // The current entry is ours wherever it is.
    assert.equal(ownHook('Stop', group(`node "${entry}" hook stop`), entry), 'current');
  } finally {
    sb.cleanup();
  }
});

test('setup and uninstall leave another package\'s hooks alone and setup still adds the guard (final review I1)', () => inSetup(async (e) => {
  const tool = path.join(path.dirname(path.dirname(e.cfg)), 'othertool');
  write(path.join(tool, 'package.json'), { name: 'othertool' });
  const main = path.join(tool, 'dist', 'cli', 'main.js').replaceAll('\\', '/');
  const theirs = {
    Stop: [group(`node "${main}" hook stop`)],
    PreToolUse: [{ matcher: 'Bash|PowerShell', hooks: [{ type: 'command', command: `node "${main}" hook pre-tool-use` },
      { type: 'command', command: 'node check.js' }] }],
  };
  write(e.settings, { hooks: theirs });
  const r = await cli(e.io, 'setup', '--apply');
  assert.equal(r.code, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /left alone|replace {2}/);
  const st = e.read(e.settings);
  assert.deepEqual(st.hooks.Stop, [...theirs.Stop, hooks(e.entry).Stop]);
  assert.deepEqual(st.hooks.PreToolUse, [...theirs.PreToolUse, hooks(e.entry).PreToolUse]);
  assert.equal((await cli(e.io, 'uninstall', '--apply')).code, 0);
  assert.deepEqual(e.read(e.settings).hooks, theirs);
}));

test('setup leaves one EKB group when an event holds two old ones (final review M2)', () => inSetup(async (e) => {
  const fx = phase4a(e.entry);
  const old4a = fx.hooks.PreToolUse[0]!;
  const old3 = PHASE3.hooks.PreToolUse[0]!;
  write(e.settings, { hooks: { PreToolUse: [old3, OTHER_PT, old4a], SessionStart: [hooks(e.entry).SessionStart, PHASE3.hooks.SessionStart[1]] } });
  const r = await cli(e.io, 'setup', '--apply');
  assert.equal(r.code, 0, r.stderr);
  const st = e.read(e.settings);
  assert.deepEqual(st.hooks.PreToolUse, [hooks(e.entry).PreToolUse, OTHER_PT]);
  assert.deepEqual(st.hooks.SessionStart, [hooks(e.entry).SessionStart]);
  assert.match(r.stdout, /^remove {2}.*settings\.json {2}hooks\.PreToolUse: /m);
  assert.equal((await cli(e.io, 'setup', '--apply')).stdout, 'nothing to change\n');
}));

test('setup upgrades a Phase 4a install in place (ruling 22; Review Focus 1)',() => inSetup(async (e) => {
  const fx = phase4a(e.entry);
  write(e.settings, fx);
  const r = await cli(e.io, 'setup', '--apply', '--strict', 'on');
  assert.equal(r.code, 0, r.stderr);
  const st = e.read(e.settings);
  assert.deepEqual(st.hooks.SessionStart, [fx.hooks.SessionStart[0], hooks(e.entry).SessionStart]);
  assert.deepEqual(st.hooks.PreToolUse, [hooks(e.entry).PreToolUse, fx.hooks.PreToolUse[1]]);
  for (const ev of ['PostToolUse', 'SubagentStart', 'Stop', 'SubagentStop'] as const) assert.deepEqual(st.hooks[ev], [hooks(e.entry)[ev]], ev);
  const lines = r.stdout.split('\n');
  assert.deepEqual(lines.filter((l) => l.startsWith('replace  ')).map((l) => l.split('  ')[2]!.split(':')[0]),
    ['hooks.SessionStart', 'hooks.PreToolUse']);
  assert.deepEqual(lines.filter((l) => /^add {2}.*settings\.json {2}hooks\./.test(l)).map((l) => l.split('  ')[2]!.split(':')[0]),
    ['hooks.PostToolUse', 'hooks.SubagentStart', 'hooks.Stop', 'hooks.SubagentStop']);
  assert.match(r.stdout, /^add {2}.*settings\.json {2}permissions\.deny: 8 rules$/m);
  assert.match(r.stdout, /^remove {2}.*settings\.json {2}permissions\.deny: 6 retired rules$/m);
  assert.deepEqual(st.permissions.deny, [...fx.permissions.deny.filter((x: string) => !isRetired(x)), ...SETUP_RULES]);
  const again = await cli(e.io, 'setup', '--apply');
  assert.equal(again.stdout, 'nothing to change\n');
}));

test('a Phase 4a group changed by hand is still left alone (spec 9.1)', () => inSetup(async (e) => {
  const fx = phase4a(e.entry);
  (fx.hooks.PreToolUse[0]!.hooks[0] as { timeout: number }).timeout = 99;
  write(e.settings, fx);
  const r = await cli(e.io, 'setup', '--apply');
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^left alone {2}.*settings\.json {2}hooks\.PreToolUse: a group changed by hand: /m);
  assert.deepEqual(e.read(e.settings).hooks.PreToolUse, fx.hooks.PreToolUse);
}));

test('setup is safe to run again (spec 9.1)', () => inSetup(async (e) => {
  assert.equal((await cli(e.io, 'setup', '--apply')).code, 0);
  const files = [e.cfg, e.settings, e.claudeMd, e.claudeJson];
  const before = files.map((f) => fs.readFileSync(f));
  const r = await cli(e.io, 'setup', '--apply');
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, 'nothing to change\n');
  assert.equal(e.io.calls.length, 1);
  files.forEach((f, i) => assert.deepEqual(fs.readFileSync(f), before[i], f));
}));

test('setup merges and never overwrites (spec 9.1)', () => inSetup(async (e) => {
  const stop = [{ hooks: [{ type: 'command', command: 'node stop.js' }] }];
  write(e.settings, { model: 'm', hooks: { SessionStart: [OTHER_SS], Stop: stop, PreToolUse: [OTHER_PT] },
    permissions: { allow: ['Bash(ls)'], deny: ['Bash(rm *)'], defaultMode: 'auto' } });
  write(e.claudeMd, '# Mine\n\nSome text.\n');
  assert.equal((await cli(e.io, 'setup', '--apply', '--strict', 'on')).code, 0);
  const st = e.read(e.settings);
  assert.deepEqual(Object.keys(st), ['model', 'hooks', 'permissions']);
  assert.deepEqual(Object.keys(st.hooks), ['SessionStart', 'Stop', 'PreToolUse', 'PostToolUse', 'SubagentStart', 'SubagentStop']);
  assert.deepEqual(st.hooks.SessionStart, [OTHER_SS, hooks(e.entry).SessionStart]);
  assert.deepEqual(st.hooks.Stop, [...stop, hooks(e.entry).Stop]);
  assert.deepEqual(st.hooks.PreToolUse, [OTHER_PT, hooks(e.entry).PreToolUse]);
  assert.deepEqual(st.permissions, { allow: ['Bash(ls)'], deny: ['Bash(rm *)', ...DENY], defaultMode: 'auto' });
  assert.equal(fs.readFileSync(e.claudeMd, 'utf8'), `# Mine\n\nSome text.\n\n${BEGIN}\n${NOTE}\n${END}\n`);
}));

test('setup migrates the Phase 3 hand install (R-21)', () => inSetup(async (e) => {
  write(e.settings, PHASE3);
  const r = await cli(e.io, 'setup', '--apply', '--strict', 'on');
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^replace {2}.*hooks\.SessionStart: /m);
  assert.match(r.stdout, /^replace {2}.*hooks\.PreToolUse: /m);
  const st = e.read(e.settings);
  assert.deepEqual(st.hooks.SessionStart, [OTHER_SS, hooks(e.entry).SessionStart]);
  assert.deepEqual(st.hooks.PreToolUse, [hooks(e.entry).PreToolUse, OTHER_PT]);
  assert.ok(!fs.readFileSync(e.settings, 'utf8').includes('src/hooks'));
  assert.ok(st.permissions.deny.includes('Bash(rm *)'));
  for (const rule of RULES34) assert.equal(st.permissions.deny.filter((x: string) => x === rule).length, 1, rule);
  assert.equal(st.permissions.deny.length, 35);
}));

test('a hook group changed by hand is left alone and reported (spec 9.1)', () => inSetup(async (e) => {
  // Ruling F2: our command with timeout 30 is "changed": kept, reported, no second group.
  const changed = { matcher: 'startup|clear|resume',
    hooks: [{ type: 'command', command: `node "${e.entry}" hook session-start`, timeout: 30, statusMessage: 'Checking EKB reviews...' }] };
  write(e.settings, { hooks: { SessionStart: [changed] } });
  const r = await cli(e.io, 'setup', '--apply');
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^left alone {2}.*settings\.json {2}hooks\.SessionStart: /m);
  assert.deepEqual(e.read(e.settings).hooks.SessionStart, [changed]);
  assert.deepEqual(e.read(e.settings).hooks.PreToolUse, [hooks(e.entry).PreToolUse]);
  // The bare form is not ours: left in place silently, and ours is added beside it.
  const bare = { matcher: 'startup', hooks: [{ type: 'command', command: 'ekb hook session-start' }] };
  write(e.settings, { hooks: { SessionStart: [bare] } });
  const again = await cli(e.io, 'setup', '--apply');
  assert.doesNotMatch(again.stdout, /left alone/);
  assert.deepEqual(e.read(e.settings).hooks.SessionStart, [bare, hooks(e.entry).SessionStart]);
}));

test('setup refuses a link and malformed JSON before it writes anything (spec 9.1)', () => inSetup(async (e) => {
  const target = path.join(path.dirname(e.cfg), '..', 'elsewhere.json');
  const cases: [string, () => boolean][] = [
    ['not json', () => { write(e.settings, '{ not json'); return true; }],
    ['an array', () => { write(e.settings, '[]'); return true; }],
    ['hooks a string', () => { write(e.settings, { hooks: 'x' }); return true; }],
    ['permissions.deny an object', () => { write(e.settings, { permissions: { deny: {} } }); return true; }],
    ['settings a link', () => link(target, e.settings)],
    ['CLAUDE.md a link', () => link(target, e.claudeMd)],
  ];
  for (const [name, make] of cases) {
    if (!make()) { e.io.out(`skipped: ${name} (no symbolic links here)`); continue; }
    const r = await cli(e.io, 'setup', '--apply');
    assert.equal(r.code, 1, name);
    assert.match(r.stderr, /^ekb: VALIDATION: /, name);
    assert.equal(fs.existsSync(e.cfg), false, name);
    assert.equal(fs.existsSync(e.db), false, name);
    assert.deepEqual(e.io.calls, [], name);
    fs.rmSync(e.settings, { force: true });
    fs.rmSync(e.claudeMd, { force: true });
  }
  if (fs.existsSync(target)) assert.equal(fs.readFileSync(target, 'utf8'), '{}');
}));

/**
 * A file symbolic link at `at` to `target`; where the platform refuses one (Windows without the privilege), a junction
 * to the target's folder, which is a link too; false when neither can be made.
 */
function link(target: string, at: string): boolean {
  write(target, '{}');
  fs.mkdirSync(path.dirname(at), { recursive: true });
  try { fs.symlinkSync(target, at, 'file'); return true; } catch { /* try a junction */ }
  try { fs.symlinkSync(path.dirname(target), at, 'junction'); return true; } catch { return false; }
}

test('setup keeps the file\'s formatting (Review Focus 2)', () => inSetup(async (e) => {
  write(e.settings, `\uFEFF${JSON.stringify({ model: 'm', permissions: { allow: ['Bash(ls)'] } }, null, 4).replaceAll('\n', '\r\n')}\r\n`);
  assert.equal((await cli(e.io, 'setup', '--apply', '--strict', 'on')).code, 0);
  const raw = fs.readFileSync(e.settings, 'utf8');
  assert.ok(raw.startsWith('\uFEFF{\r\n    "model"'));
  assert.ok(raw.endsWith('}\r\n'));
  assert.doesNotMatch(raw, /[^\r]\n/);
  const st = JSON.parse(raw.slice(1));
  assert.deepEqual(st.permissions, { allow: ['Bash(ls)'], deny: DENY });
  assert.deepEqual(st.hooks.SessionStart, [hooks(e.entry).SessionStart]);
}));

test('setup --global off turns the global database off and keeps it (spec 9.1)', () => inSetup(async (e) => {
  const copyTo = path.resolve(path.dirname(e.cfg), '..', 'copies');
  write(e.cfg, { global: { enabled: true }, backup: { copyTo } });
  assert.equal((await cli(e.io, 'setup', '--apply')).code, 0);
  assert.ok(fs.existsSync(e.db));
  const off = await cli(e.io, 'setup', '--global', 'off', '--apply');
  assert.equal(off.code, 0, off.stderr);
  assert.match(off.stdout, /^replace {2}.*config\.json {2}global\.enabled = false$/m);
  assert.equal(readMachineConfig().global.enabled, false);
  assert.equal(readMachineConfig().backup.copyTo, copyTo);
  assert.ok(fs.existsSync(e.db));
  assert.equal((await cli(e.io, 'setup', '--global', 'on', '--apply')).code, 0);
  assert.equal(readMachineConfig().global.enabled, true);
  assert.equal((await cli(e.io, 'setup', '--global', 'maybe')).code, 1);
}));

test('a new computer starts with the global database off; --global on creates it (owner 2026-12-06)', () => inSetup(async (e) => {
  const r = await cli(e.io, 'setup', '--apply');
  assert.equal(r.code, 0, r.stderr);
  assert.equal(e.read(e.cfg).global.enabled, false);
  assert.equal(fs.existsSync(e.db), false);
  assert.equal((await cli(e.io, 'setup', '--global', 'on', '--apply')).code, 0);
  assert.ok(fs.existsSync(e.db));
}));

test('setup replaces an earlier EKB note with the current one (owner 2026-12-06)', () => inSetup(async (e) => {
  write(e.claudeMd, `# Mine\n\n${BEGIN}\n${PREVIOUS_NOTES[0]}\n${END}\n`);
  const dry = await cli(e.io, 'setup');
  assert.match(dry.stdout, /^replace {2}.*CLAUDE\.md {2}the EKB section$/m);
  assert.equal((await cli(e.io, 'setup', '--apply')).code, 0);
  assert.equal(fs.readFileSync(e.claudeMd, 'utf8'), `# Mine\n\n${BEGIN}\n${NOTE}\n${END}\n`);
  assert.ok(NOTE.includes('global `~/.claude/CLAUDE.md`'), NOTE);
  assert.ok(!NOTE.includes('global knowledge goes there'), NOTE);
}));

test('setup --skip leaves a part out (ruling 4)', () => inSetup(async (e) => {
  const r = await cli(e.io, 'setup', '--skip', 'hooks', '--skip', 'note', '--skip', 'mcp', '--skip', 'skill', '--global', 'on', '--apply');
  assert.equal(r.code, 0, r.stderr);
  assert.ok(fs.existsSync(e.cfg) && fs.existsSync(e.db));
  assert.equal(fs.existsSync(e.settings), false);
  assert.equal(fs.existsSync(e.claudeMd), false);
  assert.equal(fs.existsSync(e.skill), false);
  assert.deepEqual(e.io.calls, []);
  const bad = await cli(e.io, 'setup', '--skip', 'nothing');
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /^ekb: VALIDATION: --skip takes mcp, hooks, note or skill, not nothing/);
}));

const OLD = '---\nname: ekb-integrate\n---\nold text\n';
const packaged = (): string => fs.readFileSync(SKILL_SOURCE, 'utf8');

test('setup installs the /ekb-integrate skill (owner decision 1)', () => inSetup(async (e) => {
  const dry = await cli(e.io, 'setup');
  assert.match(dry.stdout, /^add {2}.*skills[\\/]ekb-integrate[\\/]SKILL\.md {2}the \/ekb-integrate skill$/m);
  assert.match(dry.stdout, /^add {2}.*skills[\\/]ekb-browse[\\/]SKILL\.md {2}the \/ekb-browse skill$/m);
  assert.match(dry.stdout, /^add {2}.*skills[\\/]ekb-handover[\\/]SKILL\.md {2}the \/ekb-handover skill$/m);
  assert.equal(fs.existsSync(e.skill), false);
  assert.equal((await cli(e.io, 'setup', '--apply')).code, 0);
  assert.deepEqual(fs.readFileSync(e.skill), fs.readFileSync(SKILL_SOURCE));
  for (const name of ['ekb-browse', 'ekb-handover'] as const) {
    const s = skillPaths(e.io.packageRoot, name);
    assert.deepEqual(fs.readFileSync(s.file), fs.readFileSync(s.source));
  }
  assert.match((await cli(e.io, 'setup', '--apply')).stdout, /nothing to change/);
}));

test('setup replaces an older copy of the skill and keeps it (ruling 3)', async () => {
  for (const old of [OLD, OLD.replaceAll('\n', '\r\n')]) {
    await inSetup(async (e) => {
      write(e.skill, old);
      const dry = await cli(e.io, 'setup');
      assert.match(dry.stdout, /^replace {2}.*SKILL\.md {2}the \/ekb-integrate skill$/m);
      assert.match(dry.stdout, /^create {2}.*backups[\\/]claude[\\/]\d{8}T\d{9}Z {2}a copy of .*SKILL\.md as they were$/m);
      assert.equal((await cli(e.io, 'setup', '--apply')).code, 0);
      assert.equal(fs.readFileSync(e.skill, 'utf8'), packaged());
      const [dir] = fs.readdirSync(BACKUPS());
      assert.equal(fs.readFileSync(path.join(BACKUPS(), dir!, 'skills', 'ekb-integrate', 'SKILL.md'), 'utf8'), old);
    });
  }
});

test('setup keeps a copy of both skills when it replaces both (no copy overwrites another)', () => inSetup(async (e) => {
  const browse = skillPaths(e.io.packageRoot, 'ekb-browse').file;
  write(e.skill, OLD);
  write(browse, OLD.replace('name: ekb-integrate', 'name: ekb-browse'));
  assert.equal((await cli(e.io, 'setup', '--apply')).code, 0);
  const [dir] = fs.readdirSync(BACKUPS());
  assert.equal(fs.readFileSync(path.join(BACKUPS(), dir!, 'skills', 'ekb-integrate', 'SKILL.md'), 'utf8'), OLD);
  assert.equal(fs.readFileSync(path.join(BACKUPS(), dir!, 'skills', 'ekb-browse', 'SKILL.md'), 'utf8'),
    OLD.replace('name: ekb-integrate', 'name: ekb-browse'));
}));

test('setup leaves a skill it did not write alone (ruling 3; Review Focus 2)', async () => {
  for (const other of ['---\nname: other\n---\nmine\n', 'no frontmatter\n']) {
    await inSetup(async (e) => {
      write(e.skill, other);
      const r = await cli(e.io, 'setup', '--apply');
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /^left alone {2}.*SKILL\.md {2}a skill EKB did not write/m);
      assert.equal(fs.readFileSync(e.skill, 'utf8'), other);
      assert.ok(!fs.existsSync(BACKUPS()) || !fs.readdirSync(BACKUPS()).some((d) => fs.existsSync(path.join(BACKUPS(), d, 'SKILL.md'))));
    });
  }
  await inSetup(async (e) => {
    const notes = path.join(path.dirname(e.skill), 'notes.txt');
    write(notes, 'keep');
    assert.equal((await cli(e.io, 'setup', '--apply')).code, 0);
    assert.equal(fs.readFileSync(e.skill, 'utf8'), packaged());
    assert.equal(fs.readFileSync(notes, 'utf8'), 'keep');
  });
});

test('setup refuses a linked skills folder before it writes anything (spec 9.1)', () => inSetup(async (e) => {
  const elsewhere = path.join(path.dirname(e.cfg), '..', 'elsewhere');
  fs.mkdirSync(elsewhere, { recursive: true });
  fs.mkdirSync(path.dirname(path.dirname(e.skill)), { recursive: true });
  try { fs.symlinkSync(elsewhere, path.dirname(e.skill), 'junction'); } catch { e.io.out('skipped: no links here'); return; }
  const r = await cli(e.io, 'setup', '--apply');
  assert.equal(r.code, 1);
  assert.match(r.stderr, /^ekb: VALIDATION: .* is a link; EKB will not write through it/);
  assert.match(r.stderr, /hint: .*--skip skill/);
  assert.equal(fs.existsSync(e.cfg), false);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
}));

test('setup refuses a package without the skill (Review Focus 1)', () => inSetup(async (e) => {
  fs.rmSync(skillPaths(e.io.packageRoot).source);
  const r = await cli(e.io, 'setup', '--apply');
  assert.equal(r.code, 1);
  assert.match(r.stderr, /^ekb: VALIDATION: the package holds no skill file: /);
  assert.match(r.stderr, /hint: .*reinstall/);
  for (const f of [e.cfg, e.db, e.settings, e.claudeMd, e.skill]) assert.equal(fs.existsSync(f), false, f);
}));

test('setup runs only from an installed copy (spec 9.1: the live install is never the checkout)', () => inSetup(async (e) => {
  const io = fakeIo({ cwd: e.io.cwd, packageRoot: ROOT });
  const r = await cli(io, 'setup', '--apply');
  assert.equal(r.code, 1);
  assert.match(r.stderr, /^ekb: VALIDATION: /);
  assert.match(r.stderr, /hint: .*npm pack/);
  assert.equal(fs.existsSync(e.cfg), false);
  assert.equal(isInstalledCopy('C:\\x\\node_modules\\ekb'), true);
  assert.equal(isInstalledCopy('/x/lib/node_modules/ekb'), true);
  assert.equal(isInstalledCopy(ROOT), false);
}));

test('setup refuses a missing entry point (Review Focus 3)', async () => {
  await inSetup(async (e) => {
    fs.rmSync(e.entry);
    const r = await cli(e.io, 'setup', '--apply');
    assert.equal(r.code, 1);
    assert.match(r.stderr, /^ekb: VALIDATION: .*main\.js/);
    for (const f of [e.cfg, e.db, e.settings, e.claudeMd]) assert.equal(fs.existsSync(f), false, f);
    assert.deepEqual(e.io.calls, []);
  });
  await inSetup(async (e) => {
    const r = await cli(e.io, 'setup');
    assert.equal(r.code, 0);
    assert.match(r.stderr, /^warning: ekb is not on PATH/m);
  }, { ekbOnPath: false });
});

test('ekb health reports a registered hook whose entry point does not exist (ruling 7, F6)', () => inSetup(async (e) => {
  assert.equal((await cli(e.io, 'setup', '--apply')).code, 0);
  // Ruling F4: health judges the groups against the sandbox's entry point.
  assert.ok(!health(e.io.cwd, { entry: e.entry }).warnings.some((w) => w.includes('hook')));
  fs.rmSync(e.entry);
  const w = health(e.io.cwd, { entry: e.entry }).warnings;
  assert.ok(w.some((x) => x.includes('entry point does not exist') && x.includes(e.entry)), w.join('\n'));
}));

test('a registration that already exists counts as registered (ruling 6)', async () => {
  await inSetup(async (e) => {
    e.io.exec = (file, args) => { e.io.calls.push([file, ...args]); return { status: 1, stdout: '', stderr: 'MCP server ekb already exists in user config' }; };
    const r = await cli(e.io, 'setup', '--apply');
    assert.equal(r.code, 0, r.stderr);
  });
  await inSetup(async (e) => {
    const real = e.io.exec;
    e.io.exec = () => ({ status: 1, stdout: '', stderr: 'spawn ENOENT' });
    const r = await cli(e.io, 'setup', '--apply');
    assert.equal(r.code, 1);
    assert.match(r.stderr, /hint: run: claude mcp add --scope user ekb -- ekb-mcp/);
    e.io.exec = real;
    const again = await cli(e.io, 'setup', '--apply');
    assert.equal(again.code, 0, again.stderr);
    assert.equal(userMcp(), 'ours');
  });
});

const BACKUPS = (): string => path.join(process.env.EKB_HOME!, 'backups', 'claude');

test('setup keeps a copy of each file it changes (spec 9.1)', () => inSetup(async (e) => {
  write(e.settings, '{"permissions":{"allow":["Bash(ls)"]}}');
  write(e.claudeMd, '# mine\n');
  const dry = await cli(e.io, 'setup');
  assert.match(dry.stdout, /^create {2}.*backups[\\/]claude[\\/]\d{8}T\d{9}Z {2}a copy of settings\.json, CLAUDE\.md as they were$/m);
  assert.ok(!fs.existsSync(BACKUPS()));
  assert.equal((await cli(e.io, 'setup', '--apply')).code, 0);
  const [dir] = fs.readdirSync(BACKUPS());
  assert.equal(fs.readFileSync(path.join(BACKUPS(), dir!, 'settings.json'), 'utf8'), '{"permissions":{"allow":["Bash(ls)"]}}');
  assert.equal(fs.readFileSync(path.join(BACKUPS(), dir!, 'CLAUDE.md'), 'utf8'), '# mine\n');
}));

test('setup copies nothing when it creates the files (spec 9.1)', () => inSetup(async (e) => {
  const r = await cli(e.io, 'setup', '--apply');
  assert.equal(r.code, 0, r.stderr);
  assert.ok(!fs.existsSync(BACKUPS()));
  assert.doesNotMatch(r.stdout, /backups/);
}));

test('a second setup makes no copy (spec 9.1)', () => inSetup(async (e) => {
  write(e.settings, '{}');
  write(e.claudeMd, '# mine\n');
  assert.equal((await cli(e.io, 'setup', '--apply')).code, 0);
  assert.equal((await cli(e.io, 'setup', '--apply')).code, 0);
  assert.equal(fs.readdirSync(BACKUPS()).length, 1);
}));

test('a setup that fails part-way leaves the copies (Review Focus 3)', () => inSetup(async (e) => {
  write(e.settings, '{"permissions":{"allow":["Bash(ls)"]}}');
  e.io.exec = () => ({ status: 1, stdout: '', stderr: 'spawn ENOENT' });
  assert.equal((await cli(e.io, 'setup', '--apply')).code, 1);
  const [dir] = fs.readdirSync(BACKUPS());
  assert.equal(fs.readFileSync(path.join(BACKUPS(), dir!, 'settings.json'), 'utf8'), '{"permissions":{"allow":["Bash(ls)"]}}');
}));

test('another ekb server at user scope is left alone (spec 9.1)', () => inSetup(async (e) => {
  write(e.claudeJson, { mcpServers: { ekb: { command: 'other' } } });
  const r = await cli(e.io, 'setup', '--apply');
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(e.io.calls, []);
  assert.match(r.stdout, /^left alone {2}claude {2}/m);
  assert.equal(userMcp(), 'foreign');
}));

test('fakeIo.exec refuses to run outside a sandbox (tests never touch the real ~/.claude.json)', () => {
  const prev = process.env.CLAUDE_CONFIG_DIR;
  try {
    const io = fakeIo({ cwd: ROOT });
    // First a folder outside the temp folder that cannot be created (under a file), so even without the guard
    // nothing is written; only once that is refused is the unset case (the real ~/.claude.json) tried.
    process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, 'package.json', 'claude');
    assert.throws(() => io.exec('claude', MCP_ADD), /CLAUDE_CONFIG_DIR/);
    delete process.env.CLAUDE_CONFIG_DIR;
    assert.throws(() => io.exec('claude', MCP_ADD), /CLAUDE_CONFIG_DIR/);
    assert.deepEqual(io.calls, []);
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prev;
  }
});

test('realIo.exec gives up on a program that hangs and names it', () => {
  const r = realIo(300).exec('node', ['--eval', 'setTimeout(Object,3000)']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /node --eval setTimeout\(Object,3000\) timed out after 0\.3 s/);
});

test('withBlock and prune undo what EKB added (ruling 23)', () => {
  for (const text of ['', '# Mine\n']) {
    const added = withBlock(text, 'x');
    assert.equal(blockOf(added), 'x');
    assert.equal(withBlock(withBlock(added, 'y'), null), text);
  }
  assert.equal(blockOf('no section'), null);
  const o: Record<string, any> = { a: { b: [] }, keep: 1 };
  prune(o, 'a', 'b');
  assert.deepEqual(o, { keep: 1 });
  const p: Record<string, any> = { a: { b: [1] } };
  prune(p, 'a', 'b');
  assert.deepEqual(p, { a: { b: [1] } });
});

const hookKeys = (st: any): string[] => Object.keys(st.hooks ?? {});

test('a new computer gets strict false: five hook groups and no deny rules (simple mode)', () => inSetup(async (e) => {
  const r = await cli(e.io, 'setup', '--apply');
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(e.read(e.cfg), { global: { enabled: false }, backup: { copyTo: null }, strict: false });
  const st = e.read(e.settings);
  assert.deepEqual(hookKeys(st), HOOK_EVENTS.filter((ev) => ev !== 'PostToolUse'));
  assert.equal(st.permissions, undefined);
  assert.doesNotMatch(r.stdout, /PostToolUse|permissions\.deny/);
  assert.equal(readMachineConfig().strict, false);
}));

test('an existing config without the key gains strict true and keeps its six groups and 34 rules', () => inSetup(async (e) => {
  assert.equal((await cli(e.io, 'setup', '--apply', '--strict', 'on')).code, 0);
  write(e.cfg, { global: { enabled: true }, backup: { copyTo: null } });
  const before = fs.readFileSync(e.settings, 'utf8');
  const r = await cli(e.io, 'setup', '--apply');
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^replace {2}.*config\.json {2}strict = true$/m);
  assert.equal(e.read(e.cfg).strict, true);
  assert.equal(fs.readFileSync(e.settings, 'utf8'), before);
  assert.deepEqual(hookKeys(e.read(e.settings)), [...HOOK_EVENTS]);
  assert.deepEqual(e.read(e.settings).permissions.deny, DENY);
}));

test('--strict on adds the PostToolUse group and the 34 rules; --strict off removes exactly those', () => inSetup(async (e) => {
  assert.equal((await cli(e.io, 'setup', '--apply')).code, 0);
  const simple = fs.readFileSync(e.settings, 'utf8');
  const on = await cli(e.io, 'setup', '--apply', '--strict', 'on');
  assert.match(on.stdout, /^replace {2}.*config\.json {2}strict = true$/m);
  assert.match(on.stdout, /^add {2}.*settings\.json {2}hooks\.PostToolUse: /m);
  assert.match(on.stdout, /^add {2}.*settings\.json {2}permissions\.deny: 34 rules$/m);
  assert.deepEqual(e.read(e.settings).permissions.deny, DENY);
  assert.deepEqual(hookKeys(e.read(e.settings)).sort(), [...HOOK_EVENTS].sort());
  assert.match((await cli(e.io, 'setup', '--apply', '--strict', 'on')).stdout, /^nothing to change$/m);
  const off = await cli(e.io, 'setup', '--apply', '--strict', 'off');
  assert.match(off.stdout, /^remove {2}.*settings\.json {2}hooks\.PostToolUse: /m);
  assert.match(off.stdout, /^remove {2}.*settings\.json {2}permissions\.deny: 34 rules$/m);
  assert.equal(e.read(e.cfg).strict, false);
  assert.deepEqual(e.read(e.settings), JSON.parse(simple));
  assert.match((await cli(e.io, 'setup', '--apply', '--strict', 'off')).stdout, /^nothing to change$/m);
}));

test('--strict off leaves foreign deny rules and foreign PostToolUse groups alone', () => inSetup(async (e) => {
  write(e.settings, { hooks: { PostToolUse: [OTHER_PT] }, permissions: { deny: ['Bash(rm *)'] } });
  assert.equal((await cli(e.io, 'setup', '--apply', '--strict', 'on')).code, 0);
  assert.equal((await cli(e.io, 'setup', '--apply', '--strict', 'off')).code, 0);
  const st = e.read(e.settings);
  assert.deepEqual(st.hooks.PostToolUse, [OTHER_PT]);
  assert.deepEqual(st.permissions.deny, ['Bash(rm *)']);
}));

test('--strict takes on or off', () => inSetup(async (e) => {
  const r = await cli(e.io, 'setup', '--strict', 'maybe');
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /--strict takes on or off/);
}));

// Final review I1: config.json is agent-writable; a plain setup never switches a strict install to simple.
const CFG_TAMPER: [string, (cfg: string) => void][] = [
  ['strict false by hand', (cfg) => write(cfg, { global: { enabled: true }, backup: { copyTo: null }, strict: false })],
  ['config.json deleted', (cfg) => fs.rmSync(cfg)],
  ['config.json with no strict key', (cfg) => write(cfg, { global: { enabled: true }, backup: { copyTo: null } })],
];
for (const [name, tamper] of CFG_TAMPER) {
  test(`a plain setup keeps a strict install strict: ${name} (final review I1)`, () => inSetup(async (e) => {
    assert.equal((await cli(e.io, 'setup', '--apply', '--strict', 'on')).code, 0);
    const before = fs.readFileSync(e.settings, 'utf8');
    tamper(e.cfg);
    const dry = await cli(e.io, 'setup');
    assert.equal(dry.code, 0, dry.stderr);
    assert.doesNotMatch(dry.stdout, /^remove/m);
    assert.match(dry.stdout, /config\.json {2}.*strict = true/);
    const r = await cli(e.io, 'setup', '--apply');
    assert.equal(r.code, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /^remove/m);
    assert.equal(fs.readFileSync(e.settings, 'utf8'), before);
    assert.deepEqual(e.read(e.settings).permissions.deny, DENY);
    assert.deepEqual(hookKeys(e.read(e.settings)), [...HOOK_EVENTS]);
    assert.equal(e.read(e.cfg).strict, true);
  }));
}

test('setup --strict on --skip hooks warns that nothing is enforced (final review Minor 2)', () => inSetup(async (e) => {
  const r = await cli(e.io, 'setup', '--strict', 'on', '--skip', 'hooks');
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /^warning: .*--skip hooks.*/m);
  assert.doesNotMatch((await cli(e.io, 'setup', '--strict', 'off', '--skip', 'hooks')).stderr, /--skip hooks/);
}));
