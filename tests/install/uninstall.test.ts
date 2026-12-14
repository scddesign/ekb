import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { verifyBackup } from '../../src/db/backup.ts';
import { openProjectDb } from '../../src/db/open.ts';
import { claudePaths, NOTE, PREVIOUS_NOTES, skillPaths, userMcp } from '../../src/install/claude.ts';
import { BEGIN, END, withBlock } from '../../src/install/files.ts';
import { finalBackupDir, planUninstall } from '../../src/install/uninstall.ts';
import { findProject, initProject, type ProjectLocation } from '../../src/project/discover.ts';
import { knownProjects } from '../../src/project/known.ts';
import { getEntry } from '../../src/repo/entries.ts';
import { withContext } from '../../src/services/context.ts';
import { archiveRecord, createRecord, linkRecords, updateRecord } from '../../src/services/records.ts';
import { markReviewed } from '../../src/services/review.ts';
import { slug } from '../../src/services/vaultNote.ts';
import { approve } from '../fixture.ts';
import { git, sandbox } from '../helpers.ts';
import { cli, fakeIo, phase4a, stubPackage } from '../cli/helpers.ts';

const MAIN = path.resolve(import.meta.dirname, '..', '..', 'src', 'cli', 'main.ts');
const OTHER_SS = { matcher: 'startup', hooks: [{ type: 'command', command: 'node handover-reminder.js' }] };
const OTHER_PT = { matcher: 'Write', hooks: [{ type: 'command', command: 'node check.js' }] };
// A real EKB checkout, this repository: its package.json is named ekb (final review I1).
const CHECKOUT = path.resolve(import.meta.dirname, '..', '..').replaceAll('\\', '/');
const PHASE3_RULES = ['Bash', 'PowerShell'].flatMap((t) => ['ekb', 'node *src/cli/main.ts'].flatMap((c) =>
  ['review', 'review *', 'archive *', 'restore *--replace-live*'].map((s) => `${t}(${c} ${s})`)));
// Phase 4a's 32 deny rules, in order.
const RULES32 = ['Bash', 'PowerShell'].flatMap((t) => [
  ...['ekb', 'node *dist/cli/main.js', 'node *src/cli/main.ts'].flatMap((c) =>
    ['review', 'review *', 'archive *', 'restore *--replace-live*'].map((s) => `${c} ${s}`)),
  'ekb uninstall', 'ekb uninstall *', 'node *dist/cli/main.js uninstall*', 'node *src/cli/main.ts uninstall*',
].map((r) => `${t}(${r})`));
const SETUP_RULES = ['Bash', 'PowerShell'].flatMap((t) => ['ekb setup', 'ekb setup *', 'node *dist/cli/main.js setup*',
  'node *src/cli/main.ts setup*'].map((r) => `${t}(${r})`));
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

type Sb = ReturnType<typeof sandbox>;
type Env = {
  sb: Sb; io: ReturnType<typeof fakeIo>; entry: string; proj: string; projMd: string;
  settings: string; claudeMd: string; claudeJson: string; skill: string; mcp: string; projSettings: string; gitignore: string;
  /** The files spec 9.1 names, plus CLAUDE.md: their bytes, or null when absent. */
  bytes(): Record<string, Buffer | null>;
  read(file: string): any;
  /** Runs the CLI in the project folder. */
  inProj(...argv: string[]): ReturnType<typeof cli>;
};

/** A sandbox with an installed copy (a stub entry point, ruling F1) and a git project folder. */
async function inUninstall(fn: (e: Env) => Promise<void>): Promise<void> {
  const sb = sandbox();
  try {
    const io = fakeIo({ cwd: sb.mkdir('work') });
    const entry = stubPackage(io);
    const proj = sb.mkdir('proj');
    sb.gitInit(proj);
    const { skills: _skills, ...p } = claudePaths();
    const files = { ...p, skill: skillPaths(io.packageRoot).file, mcp: path.join(proj, '.mcp.json'), projSettings: path.join(proj, '.claude', 'settings.json'),
      gitignore: path.join(proj, '.gitignore') };
    await fn({
      sb, io, entry, proj, projMd: path.join(proj, 'CLAUDE.md'), ...files,
      bytes: () => Object.fromEntries(Object.entries(files).map(([k, f]) =>
        [k, fs.statSync(f, { throwIfNoEntry: false })?.isFile() ? fs.readFileSync(f) : null])),
      read: (file) => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')),
      inProj: (...argv) => cli(io, '--cwd', proj, ...argv),
    });
  } finally {
    sb.cleanup();
  }
}

const write = (file: string, data: unknown): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data, null, 2) + '\n');
};

/** BEFORE: other hooks, rules and a server everywhere; a CLAUDE.md without a final newline (Task 5 review). */
function before(e: Env): void {
  write(e.settings, { hooks: { SessionStart: [OTHER_SS], PreToolUse: [OTHER_PT] }, permissions: { allow: ['Bash(ls)'], deny: ['Bash(rm *)'] } });
  write(e.claudeJson, { numStartups: 3, mcpServers: { other: { type: 'stdio', command: 'other-mcp', args: [] } } });
  write(e.claudeMd, '# Mine\n\nSome text.');
  write(e.mcp, { mcpServers: { other: { command: 'node', args: ['other.js'] } } });
  write(e.projSettings, { model: 'm', permissions: { allow: ['Bash(npm test)'] } });
  write(e.gitignore, 'node_modules/\n');
  write(e.projMd, PROJ_MD);
}
const PROJ_MD = '# Project\n\nBuild with npm.';

const ok = (r: { code: number; stderr: string }, what = ''): void => assert.equal(r.code, 0, `${what} ${r.stderr}`);

function record(dir: string, title = 'Tunnel drops on reconnect'): string {
  return withContext(dir, 'cli', (ctx) => createRecord(ctx, { category: 'known_issue', title, summary: 's', body: 'b' }).ref);
}

/** A file symbolic link at `at`; where the platform refuses one, a junction; false when neither can be made. */
function link(target: string, at: string): boolean {
  write(target, '{}');
  fs.mkdirSync(path.dirname(at), { recursive: true });
  try { fs.symlinkSync(target, at, 'file'); return true; } catch { /* try a junction */ }
  try { fs.symlinkSync(path.dirname(target), at, 'junction'); return true; } catch { return false; }
}

test('setup and init, then uninstall and uninstall --project, give back every file (spec 9.1 acceptance)', () => inUninstall(async (e) => {
  before(e);
  const was = e.bytes();
  const json = e.read(e.claudeJson);
  ok(await cli(e.io, 'setup', '--apply'), 'setup');
  ok(await e.inProj('init'), 'init');
  record(e.proj);
  assert.notDeepEqual(e.bytes(), was);
  ok(await cli(e.io, 'uninstall', '--apply'), 'uninstall');
  ok(await e.inProj('uninstall', '--project', '--apply'), 'uninstall --project');
  const now = e.bytes();
  for (const k of ['settings', 'mcp', 'projSettings', 'gitignore', 'claudeMd', 'skill']) assert.deepEqual(now[k], was[k], k);
  assert.equal(was.skill, null);
  assert.deepEqual(e.read(e.claudeJson), json);
  assert.ok(fs.existsSync(path.join(e.proj, 'docs', 'kb', '00-START-HERE.md')));
  // Owner decision: the project's CLAUDE.md points at the vault until init takes the section out again.
  const md = fs.readFileSync(e.projMd, 'utf8');
  assert.ok(md.startsWith(PROJ_MD), md);
  assert.match(md, /## Project knowledge \(exported from EKB\)\n.* in docs\/kb\. Start at docs\/kb\/00-START-HERE\.md, and read the _index\.md/);
  ok(await e.inProj('init'), 'init again');
  assert.equal(fs.readFileSync(e.projMd, 'utf8'), PROJ_MD);
}));

test('a handover skill of the user\'s own gets a pointer to /ekb-handover, never replaced, and uninstall takes it out (owner 2026-12-14)', () => inUninstall(async (e) => {
  const skills = claudePaths().skills;
  const mine = path.join(skills, 'handover', 'SKILL.md');
  const byName = path.join(skills, 'wrap', 'SKILL.md');
  const other = path.join(skills, 'deploy', 'SKILL.md');
  const own = { [mine]: '---\nname: handover\ndescription: my wrap-up\n---\n\n# Handover\nmy steps\n',
    [byName]: '---\r\nname: session-handoff\r\n---\r\nmine', [other]: '---\nname: deploy\n---\nhandover mentioned in the body\n' };
  for (const [f, t] of Object.entries(own)) write(f, t);
  const dry = await cli(e.io, 'setup');
  assert.match(dry.stdout, /^add {2}.*handover[\\/]SKILL\.md {2}a section pointing to \/ekb-handover$/m);
  ok(await cli(e.io, 'setup', '--apply'), 'setup');
  for (const f of [mine, byName]) {
    const text = fs.readFileSync(f, 'utf8');
    assert.ok(text.startsWith(own[f]!), f);
    assert.match(text, /use the \/ekb-handover skill instead/);
  }
  assert.equal(fs.readFileSync(other, 'utf8'), own[other]);
  assert.ok(fs.existsSync(skillPaths(e.io.packageRoot, 'ekb-handover').file));
  assert.doesNotMatch(fs.readFileSync(skillPaths(e.io.packageRoot, 'ekb-handover').file, 'utf8'), /<!-- ekb:begin -->/);
  assert.match((await cli(e.io, 'setup', '--apply')).stdout, /nothing to change/);
  const un = await cli(e.io, 'uninstall');
  assert.match(un.stdout, /^remove {2}.*handover[\\/]SKILL\.md {2}the section pointing to \/ekb-handover$/m);
  ok(await cli(e.io, 'uninstall', '--apply'), 'uninstall');
  for (const [f, t] of Object.entries(own)) assert.equal(fs.readFileSync(f, 'utf8'), t, f);
}));

test('the same from nothing (spec 9.1 acceptance)', () => inUninstall(async (e) => {
  ok(await cli(e.io, 'setup', '--apply'), 'setup');
  ok(await e.inProj('init'), 'init');
  assert.ok(fs.existsSync(e.claudeMd) && fs.existsSync(e.projSettings) && fs.existsSync(e.gitignore));
  ok(await cli(e.io, 'uninstall', '--apply'), 'uninstall');
  ok(await e.inProj('uninstall', '--project', '--apply'), 'uninstall --project');
  for (const [k, v] of Object.entries(e.bytes())) {
    if (k !== 'claudeJson') assert.equal(v, null, k);
  }
  // Task 5 review: a CLAUDE.md setup created is deleted, not left empty.
  assert.equal(fs.existsSync(e.claudeMd), false);
  assert.equal(fs.existsSync(claudePaths().skills), false);
  assert.equal(fs.existsSync(path.join(e.proj, '.claude')), false);
  assert.equal(userMcp(), 'absent');
  assert.match(fs.readFileSync(e.projMd, 'utf8'), /^<!-- ekb:begin -->\n## Project knowledge/);
  ok(await e.inProj('init'), 'init again');
  assert.equal(fs.existsSync(e.projMd), false);
}));

test('uninstall keeps a file\'s formatting (Review Focus 2)', () => inUninstall(async (e) => {
  write(e.settings, `\uFEFF${JSON.stringify({ model: 'm', permissions: { allow: ['Bash(ls)'] } }, null, 4).replaceAll('\n', '\r\n')}\r\n`);
  write(e.claudeMd, '# Mine\r\nNo final newline.');
  const was = e.bytes();
  ok(await cli(e.io, 'setup', '--apply'), 'setup');
  assert.notDeepEqual(e.bytes().settings, was.settings);
  ok(await cli(e.io, 'uninstall', '--apply'), 'uninstall');
  assert.deepEqual(e.bytes().settings, was.settings);
  assert.deepEqual(e.bytes().claudeMd, was.claudeMd);
}));

test('uninstall removes the Phase 3 hand install (spec 9.1)', () => inUninstall(async (e) => {
  // Task 5 review: setup replaces a Phase 3 group in place; uninstall removes it (it reverses the hand install too).
  write(e.settings, PHASE3);
  const r = await cli(e.io, 'uninstall', '--apply');
  ok(r);
  assert.deepEqual(e.read(e.settings), { hooks: { SessionStart: [OTHER_SS], PreToolUse: [OTHER_PT] },
    permissions: { allow: ['Bash(ls)'], deny: ['Bash(rm *)'], defaultMode: 'auto' } });
  initProject(e.proj, { name: 'p3', db: 'local' });
  write(e.mcp, { mcpServers: { ekb: { command: 'node', args: [`${CHECKOUT}/src/mcp/main.ts`] } } });
  write(e.projSettings, { permissions: { allow: ['mcp__ekb__ekb_review'] }, enabledMcpjsonServers: ['ekb'] });
  ok(await e.inProj('uninstall', '--project', '--apply'));
  assert.equal(fs.existsSync(e.mcp), false);
  assert.equal(fs.existsSync(path.join(e.proj, '.claude')), false);
}));

test('a Phase 4a install upgraded by setup is still removed byte for byte (ruling F16, ruling 5)', () => inUninstall(async (e) => {
  before(e);
  const was = e.bytes().settings;
  // What the 4a setup wrote on top of BEFORE: its two groups and its 32 rules.
  write(e.settings, phase4a(e.entry));
  const up = await cli(e.io, 'setup', '--apply');
  ok(up, 'upgrade');
  assert.equal(up.stdout.split('\n').filter((l) => /^replace {2}.*settings\.json {2}hooks\./.test(l)).length, 2, up.stdout);
  assert.equal(up.stdout.split('\n').filter((l) => /^add {2}.*settings\.json {2}hooks\./.test(l)).length, 4, up.stdout);
  assert.match(up.stdout, /^add {2}.*settings\.json {2}permissions\.deny: 8 rules$/m);
  assert.deepEqual(e.read(e.settings).permissions.deny, ['Bash(rm *)', ...RULES32.filter((x) => !x.includes(' archive *')), ...SETUP_RULES]);
  const r = await cli(e.io, 'uninstall', '--apply');
  ok(r, 'uninstall');
  assert.equal(r.stdout.split('\n').filter((l) => /^remove {2}.*settings\.json {2}hooks\./.test(l)).length, 6, r.stdout);
  assert.match(r.stdout, /^remove {2}.*settings\.json {2}permissions\.deny: 34 rules$/m);
  assert.deepEqual(e.bytes().settings, was);
}));

test('uninstall removes a Phase 4a install (spec 9.1)', () => inUninstall(async (e) => {
  const fx = phase4a(e.entry);
  write(e.settings, fx);
  ok(await cli(e.io, 'uninstall', '--apply'));
  assert.deepEqual(e.read(e.settings), { hooks: { SessionStart: [fx.hooks.SessionStart[0]], PreToolUse: [fx.hooks.PreToolUse[1]] },
    permissions: { allow: ['Bash(ls)'], deny: ['Bash(rm *)'] } });
}));

test('uninstall removes Stop and SubagentStop groups of another install (ruling F2)', () => inUninstall(async (e) => {
  // Final review I1: another EKB install is recognised by its package.json.
  const pkgDir = e.sb.mkdir('elsewhere/node_modules/ekb');
  write(path.join(pkgDir, 'package.json'), { name: 'ekb' });
  const other = `node "${path.join(pkgDir, 'dist', 'cli', 'main.js').replaceAll('\\', '/')}" hook stop`;
  const mine = { hooks: [{ type: 'command', command: 'node stop.js' }] };
  write(e.settings, { hooks: { Stop: [mine, { hooks: [{ type: 'command', command: other, timeout: 10 }] }],
    SubagentStop: [{ hooks: [{ type: 'command', command: other, timeout: 10 }] }] } });
  ok(await cli(e.io, 'uninstall', '--apply'));
  assert.deepEqual(e.read(e.settings), { hooks: { Stop: [mine] } });
}));

test('uninstall lists each change and makes none without --apply (spec 9.1)', () => inUninstall(async (e) => {
  before(e);
  ok(await cli(e.io, 'setup', '--apply'), 'setup');
  e.io.calls.length = 0;
  const was = e.bytes();
  const r = await cli(e.io, 'uninstall');
  ok(r);
  for (const re of [/^remove {2}.*settings\.json {2}hooks\.SessionStart: node ".*" hook session-start$/m,
    /^remove {2}.*settings\.json {2}hooks\.PreToolUse: node ".*" hook pre-tool-use$/m,
    /^remove {2}.*settings\.json {2}hooks\.PostToolUse: node ".*" hook post-tool-use$/m,
    /^remove {2}.*settings\.json {2}hooks\.SubagentStart: node ".*" hook subagent-start$/m,
    /^remove {2}.*settings\.json {2}hooks\.Stop: node ".*" hook stop$/m,
    /^remove {2}.*settings\.json {2}hooks\.SubagentStop: node ".*" hook stop$/m,
    /^remove {2}.*settings\.json {2}permissions\.deny: 34 rules$/m, /^remove {2}.*CLAUDE\.md {2}the EKB section$/m,
    /^remove {2}.*skills[\\/]ekb-integrate[\\/]SKILL\.md {2}the \/ekb-integrate skill$/m,
    /^remove {2}.*skills[\\/]ekb-browse[\\/]SKILL\.md {2}the \/ekb-browse skill$/m,
    /^remove {2}.*skills[\\/]ekb-handover[\\/]SKILL\.md {2}the \/ekb-handover skill$/m,
    /^run {2}claude {2}mcp remove --scope user ekb$/m]) assert.match(r.stdout, re);
  assert.match(r.stdout, /\nnot applied: run ekb uninstall --apply\n$/);
  assert.deepEqual(e.bytes(), was);
  assert.deepEqual(e.io.calls, []);
  ok(await e.inProj('init'), 'init');
  const p = await e.inProj('uninstall', '--project', '--delete-data', '--to', 'out');
  ok(p);
  assert.match(p.stdout, /\nnot applied: run ekb uninstall --project --to out --delete-data --apply\n$/);
  assert.match(p.stdout, /^add {2}.*CLAUDE\.md {2}the EKB section: the knowledge is in out$/m);
  const md = fs.readFileSync(e.projMd, 'utf8');
  assert.equal(md, PROJ_MD);
  const bad = await cli(e.io, 'uninstall', '--to', 'x');
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /^ekb: VALIDATION: /);
}));

const OLD = '---\nname: ekb-integrate\n---\nold text\n';
const BACKUPS = (): string => path.join(process.env.EKB_HOME!, 'backups', 'claude');

test('uninstall removes the skill setup installed (owner decision 1)', () => inUninstall(async (e) => {
  ok(await cli(e.io, 'setup', '--apply'), 'setup');
  const r = await cli(e.io, 'uninstall', '--apply');
  ok(r);
  assert.match(r.stdout, /^remove {2}.*SKILL\.md {2}the \/ekb-integrate skill$/m);
  assert.equal(fs.existsSync(path.dirname(e.skill)), false);
  assert.equal(fs.existsSync(claudePaths().skills), false);
  ok(await cli(e.io, 'setup', '--apply'), 'setup again');
  const other = path.join(claudePaths().skills, 'other', 'SKILL.md');
  write(other, 'x');
  ok(await cli(e.io, 'uninstall', '--apply'));
  assert.equal(fs.existsSync(e.skill), false);
  assert.equal(fs.readFileSync(other, 'utf8'), 'x');
}));

test('uninstall keeps a copy of a skill that is not this version\'s and leaves a foreign one (ruling 4)', () => inUninstall(async (e) => {
  write(e.skill, OLD);
  const dry = await cli(e.io, 'uninstall');
  assert.match(dry.stdout, /^remove {2}.*SKILL\.md {2}the \/ekb-integrate skill, not this version's; a copy is kept in .*backups[\\/]claude[\\/]\d{8}T\d{9}Z$/m);
  assert.equal(fs.readFileSync(e.skill, 'utf8'), OLD);
  ok(await cli(e.io, 'uninstall', '--apply'));
  assert.equal(fs.existsSync(e.skill), false);
  const [dir] = fs.readdirSync(BACKUPS());
  assert.equal(fs.readFileSync(path.join(BACKUPS(), dir!, 'skills', 'ekb-integrate', 'SKILL.md'), 'utf8'), OLD);
  const other = '---\nname: other\n---\nmine\n';
  write(e.skill, other);
  const r = await cli(e.io, 'uninstall', '--apply');
  ok(r);
  assert.match(r.stdout, /^left alone {2}.*SKILL\.md {2}a skill EKB did not write$/m);
  assert.equal(fs.readFileSync(e.skill, 'utf8'), other);
}));

test('uninstall leaves a linked skills folder alone and removes the rest (spec 9.1)', () => inUninstall(async (e) => {
  ok(await cli(e.io, 'setup', '--apply'), 'setup');
  const skills = claudePaths().skills;
  const target = e.sb.mkdir('dotfiles-skills');
  write(path.join(target, 'ekb-integrate', 'SKILL.md'), 'x');
  fs.rmSync(skills, { recursive: true });
  try { fs.symlinkSync(target, skills, 'junction'); } catch { e.io.out('skipped: no links here'); return; }
  const r = await cli(e.io, 'uninstall', '--apply');
  ok(r);
  assert.match(r.stdout, /^left alone {2}.*skills {2}a skill folder EKB did not write \(a link or not a folder\)$/m);
  assert.equal(fs.existsSync(e.settings), false);
  assert.equal(fs.existsSync(e.claudeMd), false);
  assert.equal(userMcp(), 'absent');
  assert.ok(fs.lstatSync(skills).isSymbolicLink());
  assert.equal(fs.readFileSync(path.join(target, 'ekb-integrate', 'SKILL.md'), 'utf8'), 'x');
}));

test('uninstall leaves a skills path that is a file alone and removes the rest (spec 9.1)', () => inUninstall(async (e) => {
  ok(await cli(e.io, 'setup', '--apply'), 'setup');
  const skills = claudePaths().skills;
  fs.rmSync(skills, { recursive: true });
  write(skills, 'not a folder');
  const r = await cli(e.io, 'uninstall', '--apply');
  ok(r);
  assert.match(r.stdout, /^left alone {2}.*skills {2}a skill folder EKB did not write \(a link or not a folder\)$/m);
  assert.equal(fs.existsSync(e.settings), false);
  assert.equal(fs.readFileSync(skills, 'utf8'), 'not a folder');
}));

test('uninstall leaves other files in the skill folder (Review Focus 2)', () => inUninstall(async (e) => {
  ok(await cli(e.io, 'setup', '--apply'), 'setup');
  const notes = path.join(path.dirname(e.skill), 'notes.txt');
  write(notes, 'keep');
  ok(await cli(e.io, 'uninstall', '--apply'));
  assert.equal(fs.existsSync(e.skill), false);
  assert.equal(fs.readFileSync(notes, 'utf8'), 'keep');
}));

test('uninstall is safe to repeat and touches only its own entries (spec 9.1)', () => inUninstall(async (e) => {
  ok(await cli(e.io, 'setup', '--apply'), 'setup');
  ok(await cli(e.io, 'uninstall', '--apply'));
  const again = await cli(e.io, 'uninstall', '--apply');
  ok(again);
  assert.equal(again.stdout, 'nothing to change\n');
  // Ruling F2: our command with timeout 30 is "changed".
  const changed = { matcher: 'startup|clear|resume',
    hooks: [{ type: 'command', command: `node "${e.entry}" hook session-start`, timeout: 30, statusMessage: 'Checking EKB reviews...' }] };
  write(e.settings, { hooks: { SessionStart: [changed] } });
  const mine = `# Mine\n\n${BEGIN}\nMy own words.\n${END}\n`;
  // An earlier EKB note is EKB's own and is removed (owner 2026-12-06).
  write(e.claudeMd, `# Mine\n\n${BEGIN}\n${PREVIOUS_NOTES[0]}\n${END}\n`);
  assert.match((await cli(e.io, 'uninstall')).stdout, /^remove {2}.*CLAUDE\.md {2}the EKB section$/m);
  write(e.claudeMd, mine);
  write(e.claudeJson, { mcpServers: { ekb: { command: 'other-ekb', args: [] } } });
  e.io.calls.length = 0;
  const r = await cli(e.io, 'uninstall', '--apply');
  ok(r);
  assert.match(r.stdout, /^left alone {2}.*settings\.json {2}hooks\.SessionStart: /m);
  assert.match(r.stdout, /^left alone {2}.*CLAUDE\.md {2}/m);
  assert.match(r.stdout, /^left alone {2}claude {2}/m);
  assert.deepEqual(e.read(e.settings).hooks.SessionStart, [changed]);
  assert.equal(fs.readFileSync(e.claudeMd, 'utf8'), mine);
  assert.equal(userMcp(), 'foreign');
  assert.deepEqual(e.io.calls, []);
  // A project's foreign ekb server is left alone too.
  initProject(e.proj, { name: 'p', db: 'local' });
  write(e.mcp, { mcpServers: { ekb: { command: 'someone-else' } } });
  const p = await e.inProj('uninstall', '--project', '--apply');
  ok(p);
  assert.match(p.stdout, /^left alone {2}.*\.mcp\.json {2}/m);
  assert.deepEqual(e.read(e.mcp), { mcpServers: { ekb: { command: 'someone-else' } } });
}));

test('uninstall refuses a link and malformed JSON, as init does (spec 9.1)', () => inUninstall(async (e) => {
  ok(await cli(e.io, 'setup', '--apply'), 'setup');
  ok(await e.inProj('init'), 'init');
  e.io.calls.length = 0;
  const note = fs.readFileSync(e.claudeMd);
  write(e.settings, '{ not json');
  const r = await cli(e.io, 'uninstall', '--apply');
  assert.equal(r.code, 1);
  assert.match(r.stderr, /^ekb: VALIDATION: /);
  assert.deepEqual(fs.readFileSync(e.claudeMd), note);
  assert.deepEqual(e.io.calls, []);
  const target = path.join(e.sb.mkdir('elsewhere'), 'mcp.json');
  if (!link(target, e.mcp)) { e.io.out('skipped: a linked .mcp.json (no symbolic links here)'); return; }
  const before = e.bytes();
  const p = await e.inProj('uninstall', '--project', '--apply');
  assert.equal(p.code, 1);
  assert.match(p.stderr, /^ekb: VALIDATION: .*link/);
  assert.equal(fs.existsSync(path.join(e.proj, 'docs', 'kb')), false);
  assert.ok(fs.existsSync(path.join(e.proj, '.ekb', 'project.json')));
  assert.deepEqual(e.bytes().gitignore, before.gitignore);
  assert.deepEqual(e.bytes().projSettings, before.projSettings);
}));

test('uninstall --project writes the vault first and stops if it fails (spec 9.1)', () => inUninstall(async (e) => {
  before(e);
  ok(await e.inProj('init'), 'init');
  const title = 'Tunnel drops on reconnect';
  const ref = record(e.proj, title);
  write(path.join(e.proj, 'docs', 'kb', 'known_issue', `${ref}-${slug(title)}.md`), '# My own note\n');
  const was = e.bytes();
  const marker = fs.readFileSync(path.join(e.proj, '.ekb', 'project.json'));
  const r = await e.inProj('uninstall', '--project', '--apply');
  assert.equal(r.code, 1);
  assert.match(r.stderr, /not a note EKB wrote/);
  for (const k of ['mcp', 'projSettings', 'gitignore']) assert.deepEqual(e.bytes()[k], was[k], k);
  assert.deepEqual(fs.readFileSync(path.join(e.proj, '.ekb', 'project.json')), marker);
}));

test('uninstall --project --to writes the vault there (spec 9.1)', () => inUninstall(async (e) => {
  ok(await e.inProj('init'), 'init');
  record(e.proj);
  ok(await e.inProj('uninstall', '--project', '--to', 'vault', '--apply'));
  assert.ok(fs.existsSync(path.join(e.proj, 'vault', '00-START-HERE.md')));
  assert.ok(fs.existsSync(path.join(e.proj, 'vault', '_ekb', 'export.json')));
  assert.equal(fs.existsSync(path.join(e.proj, 'docs', 'kb')), false);
  assert.match(fs.readFileSync(e.projMd, 'utf8'), / in vault\. Start at vault\/00-START-HERE\.md/);
  // A second uninstall replaces the section; it is never added twice.
  ok(await e.inProj('init', '--vault', 'vault'), 'init');
  assert.equal(fs.existsSync(e.projMd), false);
  write(e.projMd, `# Project\n\n${BEGIN}\nAn older pointer\n${END}\n`);
  ok(await e.inProj('uninstall', '--project', '--apply'));
  const md = fs.readFileSync(e.projMd, 'utf8');
  assert.equal(md.split(BEGIN).length, 2, md);
  assert.match(md, /^# Project\n\n<!-- ekb:begin -->\n## Project knowledge \(exported from EKB\)\n.* in docs\/kb\./);
  // --delete-data never writes the vault into what it removes.
  ok(await e.inProj('init'), 'init');
  const inside = await e.inProj('uninstall', '--project', '--delete-data', '--to', '.ekb/vault');
  assert.equal(inside.code, 1);
  assert.match(inside.stderr, /^ekb: VALIDATION: .*\.ekb/);
}));

test('uninstall --project refuses a linked .ekb folder (spec 9.1)', () => inUninstall(async (e) => {
  initProject(e.proj, { name: 'p', db: 'local' });
  const real = path.join(e.sb.mkdir('elsewhere'), 'data');
  fs.renameSync(path.join(e.proj, '.ekb'), real);
  fs.symlinkSync(real, path.join(e.proj, '.ekb'), 'junction');
  const r = await e.inProj('uninstall', '--project', '--apply');
  assert.equal(r.code, 1);
  assert.match(r.stderr, /^ekb: VALIDATION: .*link/);
  assert.equal(fs.existsSync(path.join(e.proj, 'docs', 'kb')), false);
  assert.ok(fs.existsSync(path.join(real, 'project.json')));
  assert.equal(fs.existsSync(path.join(real, '.gitignore')), false);
}));

test('data stays unless --delete-data (spec 9.1; ruling 12)', () => inUninstall(async (e) => {
  ok(await e.inProj('init'), 'init');
  record(e.proj);
  ok(await e.inProj('uninstall', '--project', '--apply'));
  assert.ok(fs.existsSync(path.join(e.proj, '.ekb', 'ekb.db')));
  assert.equal(findProject(e.proj), null);
  assert.doesNotMatch(git(e.proj, 'status', '--porcelain', '--untracked-files=all'), /\.ekb/);
  const hook = spawnSync(process.execPath, [MAIN, 'hook', 'session-start'],
    { input: JSON.stringify({ cwd: e.proj, source: 'startup' }), encoding: 'utf8' });
  assert.equal(hook.status, 0);
  assert.equal(hook.stdout, '');
}));

/** A project built through the services: an issue through three revisions, a risk accepted through an approval-gated
 * transition (revision 4), an archived lesson, a relationship and one approvals row (Task 8 review). */
function rich(dir: string): { loc: ProjectLocation; ki: string; risk: string } {
  const loc = initProject(dir, { name: 'rich', db: 'local' });
  const refs = withContext(dir, 'cli', (ctx) => {
    const ki = createRecord(ctx, { category: 'known_issue', title: 'Tunnel drops on reconnect', summary: 'The tunnel drops',
      body: 'Restart the tunnel after a reconnect.', severity: 'medium', tags: ['net'] });
    updateRecord(ctx, { ref: ki.ref, expectedRevision: 1, patch: { body: 'Restart the tunnel after every reconnect.' }, reason: 'clearer' });
    updateRecord(ctx, { ref: ki.ref, expectedRevision: 2, patch: {}, transitionTo: 'investigating', reason: 'looking' });
    const risk = createRecord(ctx, { category: 'risk', title: 'Shared dev database is reachable', summary: 'Anyone on the VPN',
      body: 'The dev database listens on every interface.', severity: 'high', ext: { likelihood: 2 } });
    let rev = 1;
    for (const s of ['under_assessment', 'pending_acceptance', 'accepted']) {
      rev = updateRecord(ctx, { ref: risk.ref, expectedRevision: rev, patch: {}, transitionTo: s, reason: `to ${s}` }).revision;
    }
    markReviewed(ctx, { refs: [risk.ref] });
    const ll = createRecord(ctx, { category: 'lesson', title: 'Check the logs first', summary: 'Logs first', body: 'Logs first.' });
    linkRecords(ctx, { fromRef: ll.ref, toRef: ki.ref, type: 'relates_to' });
    archiveRecord(ctx, { ref: ll.ref, expectedRevision: 1, reason: 'old news' });
    return { ki: ki.ref, risk: risk.ref };
  });
  const db = openProjectDb(loc);
  try {
    const k = getEntry(db, refs.ki)!;
    approve(db, { entryId: k.id, revision: k.revision, baseSha: k.contentSha, kind: 'transition', toStatus: 'confirmed' });
  } finally { db.close(); }
  return { loc, ...refs };
}

type Row = Record<string, unknown>;
function query(file: string, sql: string, ...args: string[]): Row[] {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return JSON.parse(JSON.stringify(db.prepare(sql).all(...args))) as Row[]; } finally { db.close(); }
}
const dump = (file: string) => ['entries', 'revisions', 'relationships', 'approvals', 'audit_events']
  .map((t) => query(file, `SELECT * FROM ${t} ORDER BY rowid`));

for (const deleteData of [false, true]) {
  test(`uninstall, a hand edit, then init gives everything back; a second init changes nothing (spec 15 exit evidence)${deleteData ? ', with --delete-data' : ''}`,
    () => inUninstall(async (e) => {
      const old = rich(e.proj);
      const revs = query(old.loc.dbPath, 'SELECT * FROM revisions ORDER BY entry_id, revision');
      assert.ok(revs.filter((r) => r.entry_id === getId(old.loc.dbPath, old.risk)).length >= 4);
      ok(await e.inProj('uninstall', '--project', '--apply', ...(deleteData ? ['--delete-data'] : [])), 'uninstall');
      const dir = path.join(e.proj, 'docs', 'kb', 'known_issue');
      const note = path.join(dir, fs.readdirSync(dir).find((f) => f.startsWith(`${old.ki}-`))!);
      fs.writeFileSync(note, fs.readFileSync(note, 'utf8').replace('Restart the tunnel after every reconnect.', 'Restart the tunnel and the agent.'));
      const r = await e.inProj('init', '--json');
      ok(r, 'init');
      assert.equal(r.json().id, old.loc.marker.id);
      assert.equal(r.json().state, deleteData ? 'created' : 'reactivated');
      const db = findProject(e.proj)!.dbPath;
      const now = query(db, 'SELECT * FROM revisions ORDER BY entry_id, revision');
      for (const x of revs) assert.ok(now.some((y) => JSON.stringify(y) === JSON.stringify(x)), `revision ${String(x.entry_id)}/${String(x.revision)}`);
      assert.equal(now.length, revs.length + 1);
      const ki = query(db, 'SELECT revision, review_required FROM entries WHERE ref = ?', old.ki)[0]!;
      assert.deepEqual([ki.revision, ki.review_required], [4, 1]);
      if (deleteData) assert.deepEqual(query(db, 'SELECT * FROM approvals'), []);
      const after = dump(db);
      ok(await e.inProj('init'), 'second init');
      assert.deepEqual(dump(db), after);
    }));
}
const getId = (file: string, ref: string): unknown => query(file, 'SELECT id FROM entries WHERE ref = ?', ref)[0]!.id;

test('--delete-data takes a verified backup first and names it (spec 9.1)', () => inUninstall(async (e) => {
  ok(await e.inProj('init', '--db', 'profile'), 'init');
  record(e.proj);
  const id = findProject(e.proj)!.marker.id;
  const r = await e.inProj('uninstall', '--project', '--delete-data', '--apply');
  ok(r);
  const file = r.stdout.split('\n').map((l) => l.split('  ')[1] ?? '').find((t) => t.startsWith(finalBackupDir()));
  assert.ok(file, r.stdout);
  const v = verifyBackup(file);
  assert.equal(v.ok, true, v.problems.join('; '));
  assert.equal(v.meta!.project_id, id);
  assert.equal(fs.existsSync(path.join(e.proj, '.ekb')), false);
  assert.equal(fs.existsSync(path.join(e.sb.home, 'projects', id)), false);
  assert.ok(!knownProjects().some((p) => p.id === id));
  assert.deepEqual(fs.readdirSync(e.proj).filter((f) => f.startsWith('.ekb')), []);
}));

test('--delete-data refuses to remove data without a verified backup (spec 15 exit evidence)', () => inUninstall(async (e) => {
  before(e);
  ok(await e.inProj('init'), 'init');
  record(e.proj);
  write(finalBackupDir(), 'a file where the folder should be');
  const was = e.bytes();
  const r = await e.inProj('uninstall', '--project', '--delete-data', '--apply');
  assert.equal(r.code, 1);
  assert.match(r.stderr, /^ekb: BACKUP_FAILED: /);
  assert.ok(fs.existsSync(path.join(e.proj, '.ekb', 'ekb.db')));
  assert.ok(fs.existsSync(path.join(e.proj, '.ekb', 'project.json')));
  for (const k of ['mcp', 'projSettings', 'gitignore']) assert.deepEqual(e.bytes()[k], was[k], k);
}));

const WIN = { skip: process.platform !== 'win32' };

test('--delete-data on a busy database removes nothing (Review Focus 5)', WIN, () => inUninstall(async (e) => {
  before(e);
  ok(await e.inProj('init'), 'init');
  record(e.proj);
  const was = e.bytes();
  const held = new DatabaseSync(path.join(e.proj, '.ekb', 'ekb.db'));
  try {
    const r = await e.inProj('uninstall', '--project', '--delete-data', '--apply');
    assert.equal(r.code, 1);
    assert.match(r.stderr, /^ekb: BUSY: /);
    assert.match(r.stderr, /hint: .*Claude Code/);
  } finally { held.close(); }
  assert.ok(fs.existsSync(path.join(e.proj, '.ekb', 'ekb.db')));
  assert.ok(fs.existsSync(path.join(e.proj, '.ekb', 'project.json')));
  assert.deepEqual(fs.readdirSync(e.proj).filter((f) => f.startsWith('.ekb.removing-')), []);
  // The Claude files are untouched: the data is moved aside before anything else changes.
  for (const k of ['mcp', 'projSettings', 'gitignore']) assert.deepEqual(e.bytes()[k], was[k], k);
  assert.equal(fs.readFileSync(e.projMd, 'utf8'), PROJ_MD);
}));

test('the computer\'s --delete-data on a busy global database removes nothing (Review Focus 5)', WIN, () => inUninstall(async (e) => {
  before(e);
  ok(await cli(e.io, 'setup', '--apply'), 'setup');
  e.io.calls.length = 0;
  const was = e.bytes();
  const held = new DatabaseSync(path.join(e.sb.home, 'global.db'));
  try {
    const r = await cli(e.io, 'uninstall', '--delete-data', '--apply');
    assert.equal(r.code, 1);
    assert.match(r.stderr, /^ekb: BUSY: /m);
  } finally { held.close(); }
  assert.deepEqual(e.bytes(), was);
  assert.deepEqual(e.io.calls, []);
  assert.ok(fs.existsSync(path.join(e.sb.home, 'global.db')) && fs.existsSync(path.join(e.sb.home, 'config.json')));
  assert.deepEqual(fs.readdirSync(e.sb.home).filter((f) => f.includes('.removing-')), []);
}));

test('the computer\'s --delete-data removes only what EKB put in the profile folder (review)', () => inUninstall(async (e) => {
  ok(await cli(e.io, 'setup', '--apply'), 'setup');
  const stranger = path.join(e.sb.home, 'notes.txt');
  fs.writeFileSync(stranger, 'mine');
  // Ruling (data safety): backups and replaced databases are never deleted; they are listed as kept.
  const daily = path.join(e.sb.home, 'backups', 'global', 'global-20261201T000000000Z.db');
  write(daily, 'a backup');
  const replaced = path.join(e.sb.home, 'global.db.replaced-20261201T000000000Z');
  write(replaced, 'a replaced database');
  const parked = path.join(e.sb.home, 'projects', 'gone-abcdef', 'ekb.db.replaced-20261201T000000000Z');
  write(parked, 'a replaced project database');
  const r = await cli(e.io, 'uninstall', '--delete-data', '--apply');
  ok(r);
  assert.equal(fs.readFileSync(stranger, 'utf8'), 'mine');
  for (const f of [daily, replaced, parked]) assert.ok(fs.existsSync(f), f);
  assert.deepEqual(fs.readdirSync(e.sb.home).sort(), ['backups', 'global.db.replaced-20261201T000000000Z', 'notes.txt', 'projects']);
  assert.match(r.stdout, /^left alone {2}.*notes\.txt {2}/m);
  for (const k of ['backups', 'global.db.replaced-', 'projects']) {
    assert.match(r.stdout, new RegExp(`^left alone {2}.*${k.replaceAll('.', '\\.')}.* {2}kept: .*delete it by hand`, 'm'), k);
  }
  // The final backup is outside the profile and survives.
  const finals = fs.readdirSync(finalBackupDir()).filter((f) => f.endsWith('.db'));
  assert.equal(finals.length, 1);
  assert.equal(verifyBackup(path.join(finalBackupDir(), finals[0]!)).ok, true);
  // Without a global database nothing is backed up, and the output says so.
  const again = await cli(e.io, 'uninstall', '--delete-data');
  assert.match(again.stdout, /no global database: nothing to back up/);
  assert.doesNotMatch(again.stdout, /final backup/);
}));

test('uninstall --project outside a project (Review Focus 5)', () => inUninstall(async (e) => {
  const r = await e.inProj('uninstall', '--project');
  assert.equal(r.code, 1);
  assert.match(r.stderr, /^ekb: PROJECT_NOT_INITIALIZED: /);
  ok(await e.inProj('init'), 'init');
  ok(await e.inProj('uninstall', '--project', '--apply'));
  const again = await e.inProj('uninstall', '--project', '--apply');
  assert.equal(again.code, 1);
  assert.match(again.stderr, /^ekb: PROJECT_NOT_INITIALIZED: .*already uninstalled.*data is kept/);
}));

test('the computer\'s uninstall lists the projects still installed (spec 9.1; ruling 14)', () => inUninstall(async (e) => {
  before(e);
  ok(await cli(e.io, 'setup', '--apply'), 'setup');
  ok(await e.inProj('init'), 'init');
  const was = e.bytes();
  const r = await cli(e.io, 'uninstall', '--apply');
  ok(r);
  assert.ok(r.stdout.split('\n').some((l) => l.startsWith('left alone  ') && l.includes(e.proj) && l.includes('ekb uninstall --project')), r.stdout);
  for (const k of ['mcp', 'projSettings', 'gitignore']) assert.deepEqual(e.bytes()[k], was[k], k);
  assert.ok(fs.existsSync(path.join(e.proj, '.ekb', 'project.json')));
  // A retired project keeps its data: the line says how to remove it.
  ok(await e.inProj('uninstall', '--project', '--apply'), 'uninstall --project');
  const retired = await cli(e.io, 'uninstall');
  assert.ok(retired.stdout.split('\n').some((l) => l.includes(e.proj) && l.endsWith('ekb uninstall --project --delete-data')), retired.stdout);
}));

test('the computer\'s --delete-data waits for the projects (ruling 14)', () => inUninstall(async (e) => {
  ok(await cli(e.io, 'setup', '--apply'), 'setup');
  ok(await e.inProj('init', '--db', 'profile'), 'init');
  const id = findProject(e.proj)!.marker.id;
  const r = await cli(e.io, 'uninstall', '--delete-data', '--apply');
  assert.equal(r.code, 1);
  assert.match(r.stderr, new RegExp(`^ekb: VALIDATION: .*${id}`));
  assert.ok(fs.existsSync(path.join(e.sb.home, 'global.db')));
  ok(await e.inProj('uninstall', '--project', '--delete-data', '--apply'), 'uninstall --project');
  const done = await cli(e.io, 'uninstall', '--delete-data', '--apply');
  ok(done);
  assert.equal(fs.existsSync(e.sb.home), false);
  const backups = fs.readdirSync(finalBackupDir()).filter((f) => /^global-.*\.db$/.test(f));
  assert.equal(backups.length, 1);
  assert.ok(done.stdout.includes(path.join(finalBackupDir(), backups[0]!)));
  assert.equal(verifyBackup(path.join(finalBackupDir(), backups[0]!)).ok, true);
}));

test('uninstall says to remove the package last (Review Focus 3)', () => inUninstall(async (e) => {
  const r = await cli(e.io, 'uninstall');
  ok(r);
  assert.match(r.stderr, /npm uninstall -g ekb/);
}));

test('the note section setup added comes out byte for byte (Task 5 review)', () => {
  for (const text of ['', '# Mine\n', '# Mine', '# Mine\r\n', '# Mine\n\n', 'a\r\nb']) {
    assert.equal(withBlock(withBlock(text, NOTE), null), text, JSON.stringify(text));
  }
});

test('uninstall --project with a linked CLAUDE.md finishes and leaves the link alone (review)', () => inUninstall(async (e) => {
  ok(await e.inProj('init'), 'init');
  const target = e.sb.mkdir('agents');
  fs.symlinkSync(target, e.projMd, 'junction');
  const r = await e.inProj('uninstall', '--project', '--apply');
  ok(r);
  assert.match(r.stdout, /^left alone {2}.*CLAUDE\.md {2}.*link/m);
  assert.deepEqual(fs.readdirSync(target), []);
  assert.ok(fs.lstatSync(e.projMd).isSymbolicLink());
  assert.ok(fs.existsSync(path.join(e.proj, '.ekb', 'project.retired.json')));
}));

test('uninstall with a linked user CLAUDE.md leaves the link alone and removes the rest (final review I4)', () => inUninstall(async (e) => {
  ok(await cli(e.io, 'setup', '--apply'), 'setup');
  const target = e.sb.mkdir('dotfiles');
  fs.rmSync(e.claudeMd);
  fs.symlinkSync(target, e.claudeMd, 'junction');
  const r = await cli(e.io, 'uninstall', '--apply');
  ok(r, 'uninstall');
  assert.match(r.stdout, /^left alone {2}.*CLAUDE\.md {2}a link: the EKB section is not read or changed/m);
  // Setup created the settings file, so with the hooks and rules gone nothing of it is left.
  assert.equal(fs.existsSync(e.settings), false);
  assert.equal(userMcp(), 'absent');
  assert.ok(fs.lstatSync(e.claudeMd).isSymbolicLink());
  assert.deepEqual(fs.readdirSync(target), []);
}));

test('uninstall --project --delete-data names the older backups and replaced databases it deletes (final review I5)', () => inUninstall(async (e) => {
  ok(await e.inProj('init'), 'init');
  record(e.proj);
  const id = findProject(e.proj)!.marker.id;
  for (const s of ['20261201T000000000Z', '20261202T000000000Z']) {
    write(path.join(e.proj, '.ekb', 'backups', `${id}-${s}.db`), 'x');
    write(path.join(e.proj, '.ekb', 'backups', `${id}-${s}.db.sha256`), 'x');
  }
  write(path.join(e.proj, '.ekb', 'ekb.db.replaced-20261203T000000000Z'), 'a replaced database');
  const r = await e.inProj('uninstall', '--project', '--delete-data');
  ok(r);
  assert.match(r.stdout, /^remove {2}.*\.ekb {2}the project data, with 2 older backups and 1 replaced database$/m);
  assert.ok(fs.existsSync(path.join(e.proj, '.ekb', 'ekb.db.replaced-20261203T000000000Z')));
}));

test('the profile folder is removed only if it is empty when uninstall gets there (review)', () => inUninstall(async (e) => {
  ok(await cli(e.io, 'setup', '--apply'), 'setup');
  const plan = planUninstall({ deleteData: true }, e.io);
  const late = path.join(e.sb.home, 'late.txt');
  fs.writeFileSync(late, 'written after the plan');
  await plan.apply();
  assert.equal(fs.readFileSync(late, 'utf8'), 'written after the plan');
  assert.equal(fs.existsSync(path.join(e.sb.home, 'global.db')), false);
}));
