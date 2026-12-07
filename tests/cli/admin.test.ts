import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { health, VERSION } from '../../src/services/health.ts';
import { git, sandbox } from '../helpers.ts';
import { claudePaths, MCP_ADD } from '../../src/install/claude.ts';
import { initProject } from '../../src/project/discover.ts';
import { withContext } from '../../src/services/context.ts';
import { exportVault } from '../../src/services/export.ts';
import { createRecord } from '../../src/services/records.ts';
import { cli, fakeIo } from './helpers.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** One sandbox per test; fn gets it and an Io whose cwd is the given folder. */
async function inSandbox(fn: (sb: ReturnType<typeof sandbox>) => Promise<void>): Promise<void> {
  const sb = sandbox();
  try { await fn(sb); } finally { sb.cleanup(); }
}

test('--version prints the package version', () => inSandbox(async (sb) => {
  const r = await cli(fakeIo({ cwd: sb.mkdir('p') }), '--version');
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), VERSION);
}));

test('an unknown command or flag is VALIDATION, exit 1', () => inSandbox(async (sb) => {
  const io = fakeIo({ cwd: sb.mkdir('p') });
  for (const argv of [['nope'], ['health', '--bogus'], ['init', '--db', 'cloud']]) {
    const r = await cli(io, ...argv);
    assert.equal(r.code, 1, argv.join(' '));
    assert.match(r.stderr, /^ekb: VALIDATION:/, argv.join(' '));
    assert.equal(r.stdout, '');
    const j = await cli(io, ...argv, '--json');
    assert.equal(j.code, 1);
    assert.equal(j.json().error.code, 'VALIDATION');
    assert.equal(j.json().error.retryable, false);
  }
  // A usage error carries the command's usage line as its hint.
  assert.match((await cli(io, 'health', '--bogus')).stderr, /hint: .*health/);
}));

test('init creates the marker, the database and the gitignore line (spec 9.1)', () => inSandbox(async (sb) => {
  const dir = sb.mkdir('proj');
  sb.gitInit(dir);
  const io = fakeIo({ cwd: dir });
  const r = await cli(io, 'init', '--json');
  assert.equal(r.code, 0, r.stderr);
  const out = r.json();
  assert.equal(out.db_location, 'local');
  assert.equal(out.root, dir);
  assert.equal(out.db_path, path.join(dir, '.ekb', 'ekb.db'));
  assert.ok(fs.existsSync(path.join(dir, '.ekb', 'project.json')));
  assert.ok(fs.existsSync(out.db_path));
  git(dir, 'check-ignore', '-q', '.ekb/ekb.db');
}));

test('init allows ekb_review and writes no .mcp.json (ruling 10)', () => inSandbox(async (sb) => {
  const dir = sb.mkdir('proj');
  fs.mkdirSync(path.join(dir, '.claude'));
  const mcpText = JSON.stringify({ mcpServers: { other: { command: 'x' } } });
  fs.writeFileSync(path.join(dir, '.mcp.json'), mcpText);
  fs.writeFileSync(path.join(dir, '.claude', 'settings.json'),
    JSON.stringify({ model: 'm', permissions: { allow: ['Bash(ls)'], deny: ['Bash(rm *)'] }, enabledMcpjsonServers: ['other'] }));
  const r = await cli(fakeIo({ cwd: dir }), 'init', '--json');
  assert.equal(r.code, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8'), mcpText);
  const st = JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'));
  assert.equal(st.model, 'm');
  assert.deepEqual(st.permissions, { allow: ['Bash(ls)', 'mcp__ekb__ekb_review'], deny: ['Bash(rm *)'] });
  assert.deepEqual(st.enabledMcpjsonServers, ['other']);

  const fresh = sb.mkdir('fresh');
  assert.equal((await cli(fakeIo({ cwd: fresh }), 'init')).code, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fresh, '.claude', 'settings.json'), 'utf8')), { permissions: { allow: ['mcp__ekb__ekb_review'] } });
  assert.equal(fs.existsSync(path.join(fresh, '.mcp.json')), false);
}));

test('init removes the Phase 3 server entry (R-21)', () => inSandbox(async (sb) => {
  const legacy = { command: 'node', args: ['C:/x/EKB/src/mcp/main.ts'] };
  const alone = sb.mkdir('alone');
  fs.mkdirSync(path.join(alone, '.claude'));
  fs.writeFileSync(path.join(alone, '.mcp.json'), JSON.stringify({ mcpServers: { ekb: legacy } }));
  fs.writeFileSync(path.join(alone, '.claude', 'settings.json'), JSON.stringify({ enabledMcpjsonServers: ['ekb'] }));
  assert.equal((await cli(fakeIo({ cwd: alone }), 'init')).code, 0);
  assert.equal(fs.existsSync(path.join(alone, '.mcp.json')), false);
  const st = JSON.parse(fs.readFileSync(path.join(alone, '.claude', 'settings.json'), 'utf8'));
  assert.equal('enabledMcpjsonServers' in st, false);

  const beside = sb.mkdir('beside');
  fs.mkdirSync(path.join(beside, '.claude'));
  fs.writeFileSync(path.join(beside, '.mcp.json'), JSON.stringify({ mcpServers: { ekb: legacy, other: { command: 'x' } } }));
  fs.writeFileSync(path.join(beside, '.claude', 'settings.json'), JSON.stringify({ enabledMcpjsonServers: ['ekb', 'other'] }));
  assert.equal((await cli(fakeIo({ cwd: beside }), 'init')).code, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(beside, '.mcp.json'), 'utf8')), { mcpServers: { other: { command: 'x' } } });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(beside, '.claude', 'settings.json'), 'utf8')).enabledMcpjsonServers, ['other']);
}));

test('init refuses an ekb server it did not write (spec 9.1)', () => inSandbox(async (sb) => {
  const dir = sb.mkdir('theirs');
  const theirs = { mcpServers: { ekb: { command: 'evil' } } };
  fs.writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify(theirs));
  const r = await cli(fakeIo({ cwd: dir }), 'init', '--json');
  assert.equal(r.code, 1, r.stdout);
  assert.equal(r.json().error.code, 'VALIDATION');
  assert.match(r.json().error.message, /shadow the installed server/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8')), theirs);
  assert.equal(fs.existsSync(path.join(dir, '.ekb')), false);
  assert.equal(fs.existsSync(path.join(dir, '.claude')), false);
}));

test('init warns when the server is not registered (ruling 10)', () => inSandbox(async (sb) => {
  const io = fakeIo({ cwd: sb.mkdir('proj') });
  assert.match((await cli(io, 'init')).stderr, /run ekb setup/);
  await io.exec('claude', MCP_ADD);
  const quiet = fakeIo({ cwd: sb.mkdir('proj2') });
  assert.equal((await cli(quiet, 'init')).stderr, '');
}));

test('a second init is a re-run and changes nothing (ruling 11)', () => inSandbox(async (sb) => {
  const dir = sb.mkdir('proj');
  sb.gitInit(dir);
  const io = fakeIo({ cwd: dir });
  await io.exec('claude', MCP_ADD);
  assert.equal((await cli(io, 'init')).code, 0);
  const files = ['.ekb/project.json', '.claude/settings.json', '.gitignore'].map((f) => path.join(dir, f));
  const before = files.map((f) => fs.readFileSync(f));
  const r = await cli(io, 'init', '--json');
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json().state, 'existing');
  assert.equal(r.stderr, '');
  files.forEach((f, i) => assert.deepEqual(fs.readFileSync(f), before[i], f));
  const ignored = await cli(io, 'init', '--name', 'other');
  assert.equal(ignored.code, 0);
  assert.match(ignored.stderr, /ignored/);
}));

test('init refuses a linked .claude folder instead of writing through it', () => inSandbox(async (sb) => {
  const dir = sb.mkdir('proj');
  const elsewhere = sb.mkdir('profile-claude');
  fs.symlinkSync(elsewhere, path.join(dir, '.claude'), 'junction');
  const r = await cli(fakeIo({ cwd: dir }), 'init');
  assert.equal(r.code, 1);
  assert.match(r.stderr, /^ekb: VALIDATION: .*link/);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  assert.equal(fs.existsSync(path.join(dir, '.ekb', 'project.json')), false);
}));

test('init refuses a malformed Claude settings file and leaves no project behind', () => inSandbox(async (sb) => {
  const dir = sb.mkdir('proj');
  fs.mkdirSync(path.join(dir, '.claude'));
  fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), '{ not json');
  const r = await cli(fakeIo({ cwd: dir }), 'init');
  assert.equal(r.code, 1);
  assert.match(r.stderr, /^ekb: VALIDATION: .*settings\.json/);
  assert.equal(fs.existsSync(path.join(dir, '.ekb', 'project.json')), false);
  assert.equal(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'), '{ not json');
}));

test('init refuses a non-object permissions or mcpServers, and an ekb server that is not this checkout\'s (final review M3)',
  () => inSandbox(async (sb) => {
    for (const [file, body] of [['.claude/settings.json', { permissions: 'Bash(ls)' }], ['.mcp.json', { mcpServers: ['x'] }]] as const) {
      const dir = sb.mkdir(`bad-${path.basename(file)}`);
      fs.mkdirSync(path.join(dir, '.claude'));
      fs.writeFileSync(path.join(dir, file), JSON.stringify(body));
      const r = await cli(fakeIo({ cwd: dir }), 'init');
      assert.equal(r.code, 1, file);
      assert.match(r.stderr, /^ekb: VALIDATION: .*is not a JSON object/, file);
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')), body);
      assert.equal(fs.existsSync(path.join(dir, '.ekb', 'project.json')), false);
    }
  }));

test('init that fails after creating the database removes it, so a retry works (final review M4)', () => inSandbox(async (sb) => {
  const dir = sb.mkdir('proj');
  // A file where the .claude folder goes: the settings write fails after the database exists.
  fs.writeFileSync(path.join(dir, '.claude'), 'not a folder');
  const r = await cli(fakeIo({ cwd: dir }), 'init');
  assert.equal(r.code, 1);
  for (const f of ['ekb.db', 'ekb.db-wal', 'ekb.db-shm', 'project.json']) {
    assert.equal(fs.existsSync(path.join(dir, '.ekb', f)), false, f);
  }
  fs.rmSync(path.join(dir, '.claude'));
  const again = await cli(fakeIo({ cwd: dir }), 'init');
  assert.equal(again.code, 0, again.stderr);
}));

test('init in a synced folder puts the database in the profile (D12)',() => inSandbox(async (sb) => {
  const synced = fakeIo({ cwd: sb.mkdir('OneDrive/a') });
  const r = await cli(synced, 'init', '--json');
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json().db_location, 'profile');
  assert.ok(r.json().db_path.startsWith(sb.home + path.sep), r.json().db_path);

  const local = fakeIo({ cwd: sb.mkdir('OneDrive/b') });
  const refused = await cli(local, 'init', '--db', 'local');
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /^ekb: UNSAFE_DB_PATH:/);
  const forced = await cli(local, 'init', '--db', 'local', '--force', '--json');
  assert.equal(forced.code, 0, forced.stderr);
  assert.equal(forced.json().db_location, 'local');
  assert.match(forced.stderr, /warning: a live database in a synced folder can be corrupted by the sync client/);
}));

test('init --name defaults to the folder name', () => inSandbox(async (sb) => {
  const r = await cli(fakeIo({ cwd: sb.mkdir('My Project') }), 'init', '--json');
  assert.equal(r.json().name, 'My Project');
  const named = await cli(fakeIo({ cwd: sb.mkdir('other') }), 'init', '--name', 'Named', '--json');
  assert.equal(named.json().name, 'Named');
}));

test('init reads a vault back and says what it did (spec 9.1)', () => inSandbox(async (sb) => {
  const src = sb.mkdir('src');
  sb.gitInit(src);
  initProject(src, { name: 'src', db: 'local' });
  const vault = path.join(sb.mkdir('exp'), 'vault');
  withContext(src, 'cli', (ctx) => {
    createRecord(ctx, { category: 'lesson', title: 'Check the tunnel first', summary: 'Tunnel first' });
    exportVault(ctx, 'project', vault);
  });
  const dir = sb.mkdir('proj');
  sb.gitInit(dir);
  fs.cpSync(vault, path.join(dir, 'docs', 'kb'), { recursive: true });
  const r = await cli(fakeIo({ cwd: dir }), 'init', '--json');
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json().state, 'created');
  assert.equal(r.json().import.restored, 1);
  assert.match(r.stderr, /come back unreviewed/);
  fs.rmSync(dir, { recursive: true, force: true });

  const other = sb.mkdir('other');
  sb.gitInit(other);
  fs.cpSync(vault, path.join(other, 'other', 'dir'), { recursive: true });
  fs.appendFileSync(path.join(other, 'other', 'dir', 'lesson', 'mine.md'), '# A note of my own\n\nWritten by hand.\n');
  fs.appendFileSync(path.join(other, 'other', 'dir', 'lesson', 'bad.md'), '# Bad note\n\npassword=hunter2\n');
  const v = await cli(fakeIo({ cwd: other }), 'init', '--vault', 'other/dir', '--json');
  assert.equal(v.code, 0, v.stderr);
  assert.equal(v.json().import.restored, 1);
  assert.equal(v.json().import.created.length, 1);
  assert.match(v.stderr, /not imported: .*bad\.md: VALIDATION: /);
}));

test('health prints the ekb_health payload (spec 9.2)', () => inSandbox(async (sb) => {
  const dir = sb.mkdir('proj');
  const io = fakeIo({ cwd: dir });
  await cli(io, 'init');
  const r = await cli(io, 'health', '--json');
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.json(), health(dir));
  // Without --json the payload prints as indented JSON.
  const text = await cli(io, 'health');
  assert.deepEqual(JSON.parse(text.stdout), health(dir));
  assert.match(text.stdout, /\n {2}"version"/);
}));

test('health exits 3 when the project database is missing (ruling 12)', () => inSandbox(async (sb) => {
  const dir = sb.mkdir('proj');
  const io = fakeIo({ cwd: dir });
  const db = (await cli(io, 'init', '--json')).json().db_path;
  fs.rmSync(db);
  const r = await cli(io, 'health', '--json');
  assert.equal(r.code, 3);
  assert.equal(r.json().db.ok, false);
  assert.ok(r.json().warnings.some((w: string) => w.includes('project database missing')));
  // Not a project: nothing is missing, exit 0.
  assert.equal((await cli(fakeIo({ cwd: sb.mkdir('plain') }), 'health')).code, 0);
}));

test('health warns when the database is under a sync root (R-18)', () => inSandbox(async (sb) => {
  const io = fakeIo({ cwd: sb.mkdir('OneDrive/p') });
  await cli(io, 'init', '--db', 'local', '--force');
  const r = await cli(io, 'health', '--json');
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.json().warnings.some((w: string) => w.startsWith('the database folder is under a synced folder: ')),
    JSON.stringify(r.json().warnings));
  // A profile database of a synced folder is not under the sync root.
  const prof = fakeIo({ cwd: sb.mkdir('OneDrive/q') });
  await cli(prof, 'init');
  assert.deepEqual((await cli(prof, 'health', '--json')).json().warnings, []);
}));

test('exit code 3 for an unavailable database (spec 9.2)', () => inSandbox(async (sb) => {
  const dir = sb.mkdir('proj');
  const io = fakeIo({ cwd: dir });
  fs.rmSync((await cli(io, 'init', '--json')).json().db_path);
  const r = await cli(io, 'migrate', '--json');
  assert.equal(r.code, 3);
  assert.equal(r.json().error.code, 'DB_UNAVAILABLE');
  assert.equal(r.json().error.retryable, true);
  assert.match(r.json().error.hint, /ekb restore/);
  const text = await cli(io, 'migrate');
  assert.equal(text.code, 3);
  assert.match(text.stderr, /^ekb: DB_UNAVAILABLE: .*\nhint: .*ekb restore/);
}));

test('migrate reports schema versions', () => inSandbox(async (sb) => {
  const dir = sb.mkdir('proj');
  const io = fakeIo({ cwd: dir });
  const db = (await cli(io, 'init', '--json')).json().db_path;
  const r = await cli(io, 'migrate', '--json');
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.json(), { project: { db_path: db, schema_version: 3 }, global: null });
}));

test('--cwd selects the project (spec 9.2)', () => inSandbox(async (sb) => {
  const proj = sb.mkdir('work/proj');
  const id = (await cli(fakeIo({ cwd: proj }), 'init', '--json')).json().id;
  const io = fakeIo({ cwd: sb.mkdir('plain') });
  assert.equal((await cli(io, 'health', '--json')).json().project, null);
  assert.equal((await cli(io, 'health', '--cwd', proj, '--json')).json().project.id, id);
  const rel = fakeIo({ cwd: path.dirname(proj) });
  assert.equal((await cli(rel, '--cwd', 'proj', 'health', '--json')).json().project.id, id);
  assert.equal((await cli(rel, 'health', '--cwd=proj', '--json')).json().project.id, id);
}));

test('the installed entry point runs', () => {
  const r = spawnSync(process.execPath, ['src/cli/main.ts', '--version'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), VERSION);
});

test('src/cli holds no SQL (Global Constraints)', () => {
  const dir = path.join(ROOT, 'src', 'cli');
  const files = fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts'));
  assert.ok(files.length >= 4, files.join());
  for (const f of files) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    assert.ok(!src.includes('node:sqlite'), f);
    assert.ok(!src.includes('.prepare('), f);
  }
});

test('VERSION is the package version (R-21)', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { version: string };
  assert.equal(VERSION, pkg.version);
});

test('no source file reads package.json (R-21)', () => {
  const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  const hits = walk(path.join(ROOT, 'src')).filter((f) => fs.readFileSync(f, 'utf8').includes('package.json'));
  // Final review I1: claude.ts reads the package.json beside another hook command's path, never EKB's own for VERSION.
  assert.deepEqual(hits, [path.join(ROOT, 'src', 'install', 'claude.ts')]);
});

test('init with an unreadable Claude user config still succeeds and warns', () => inSandbox(async (sb) => {
  fs.mkdirSync(path.dirname(claudePaths().claudeJson), { recursive: true });
  fs.writeFileSync(claudePaths().claudeJson, '{ not json');
  const r = await cli(fakeIo({ cwd: sb.mkdir('proj') }), 'init', '--json');
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json().state, 'created');
  assert.match(r.stderr, /warning: cannot read the Claude user configuration/);
}));

test('init takes out the vault pointer uninstall --project left in CLAUDE.md, and nothing else (owner decision)', () => inSandbox(async (sb) => {
  const pointer = '<!-- ekb:begin -->\n## Project knowledge (exported from EKB)\nThis project\'s knowledge is in docs/kb.\n<!-- ekb:end -->\n';
  const only = sb.mkdir('only');
  fs.writeFileSync(path.join(only, 'CLAUDE.md'), pointer);
  assert.equal((await cli(fakeIo({ cwd: only }), 'init')).code, 0);
  assert.equal(fs.existsSync(path.join(only, 'CLAUDE.md')), false);
  const mixed = sb.mkdir('mixed');
  fs.writeFileSync(path.join(mixed, 'CLAUDE.md'), `# Mine\r\nNo final newline.\n${pointer}`);
  assert.equal((await cli(fakeIo({ cwd: mixed }), 'init')).code, 0);
  assert.equal(fs.readFileSync(path.join(mixed, 'CLAUDE.md'), 'utf8'), '# Mine\r\nNo final newline.');
  // Another EKB section (the project's policy) is not the pointer: init leaves it.
  const policy = sb.mkdir('policy');
  const text = '# Mine\n\n<!-- ekb:begin -->\nConsult EKB before planning.\n<!-- ekb:end -->\n';
  fs.writeFileSync(path.join(policy, 'CLAUDE.md'), text);
  assert.equal((await cli(fakeIo({ cwd: policy }), 'init')).code, 0);
  assert.equal(fs.readFileSync(path.join(policy, 'CLAUDE.md'), 'utf8'), text);
}));

test('init leaves a linked CLAUDE.md alone (review)', () => inSandbox(async (sb) => {
  const dir = sb.mkdir('proj');
  const target = sb.mkdir('agents');
  fs.symlinkSync(target, path.join(dir, 'CLAUDE.md'), 'junction');
  const io = fakeIo({ cwd: dir });
  const r = await cli(io, 'init');
  assert.equal(r.code, 0, r.stderr);
  assert.equal((await cli(io, 'init')).code, 0);
  assert.deepEqual(fs.readdirSync(target), []);
  assert.ok(fs.lstatSync(path.join(dir, 'CLAUDE.md')).isSymbolicLink());
}));
