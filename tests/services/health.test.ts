import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { openGlobalDb, openProjectDb } from '../../src/db/open.ts';
import { globalDbPath } from '../../src/db/paths.ts';
import { initProject } from '../../src/project/discover.ts';
import { health } from '../../src/services/health.ts';
import { claudePaths, skillPaths } from '../../src/install/claude.ts';
import { planSetup } from '../../src/install/setup.ts';
import { sandbox } from '../helpers.ts';
import { fakeIo, phase4a, stubPackage } from '../cli/helpers.ts';

test('health never throws: a folder that is not a project reports the global database only', () => {
  const sb = sandbox();
  try {
    openGlobalDb().close();
    const h = health(sb.mkdir('plain'));
    assert.equal(h.project, null);
    assert.equal(h.db.path, globalDbPath());
    assert.equal(h.db.ok, true);
    assert.equal(h.db.wal, true);
    assert.equal(h.db.integrity_quick, 'ok');
    assert.equal(h.db.schema_version, 3);
    assert.equal(h.capabilities.contract, 1);
    assert.equal(h.capabilities.repo_copy, false);
    assert.equal(h.capabilities.receipts, false);
    assert.equal(h.capabilities.review, 'flag');
    assert.equal('approval' in h.capabilities, false);
    assert.equal(h.capabilities.idempotency, 'source_key');
    assert.equal(h.capabilities.tools.length, 15);
    const risk = h.capabilities.categories.find((c) => c.id === 'risk')!;
    assert.equal(risk.ext_schema, 'RiskExt');
    for (const s of ['identified', 'pending_acceptance', 'accepted', 'reopened']) assert.ok(risk.statuses.includes(s), s);
    // moves say which transition_to is legal from each status; reassessment-only moves are left out.
    assert.ok(risk.moves.identified!.length > 0);
    assert.ok(!(risk.moves.accepted ?? []).includes('reopened'));
    assert.equal(h.last_backup, null);
    assert.deepEqual(h.warnings, []);
  } finally { sb.cleanup(); }
});

test('health never throws: a corrupt project marker becomes a warning', () => {
  const sb = sandbox();
  try {
    const dir = sb.mkdir('proj');
    sb.gitInit(dir);
    const loc = initProject(dir, { name: 'h', db: 'profile' });
    fs.writeFileSync(path.join(loc.root, '.ekb', 'project.json'), '{ not json');
    const h = health(dir);
    assert.equal(h.project, null);
    assert.ok(h.warnings.some((w) => /Invalid project marker/.test(w)), JSON.stringify(h.warnings));
  } finally { sb.cleanup(); }
});

test('health never throws: a relative cwd becomes a warning', () => {
  const sb = sandbox();
  try {
    const h = health('relative/dir');
    assert.equal(h.project, null);
    assert.ok(h.warnings.some((w) => /absolute/.test(w)), JSON.stringify(h.warnings));
  } finally { sb.cleanup(); }
});

test('health reports the project database', () => {
  const sb = sandbox();
  try {
    const dir = sb.mkdir('proj');
    sb.gitInit(dir);
    const loc = initProject(dir, { name: 'h', db: 'profile' });
    openProjectDb(loc).close();
    const h = health(dir);
    assert.equal(h.project?.id, loc.marker.id);
    assert.equal(h.project?.db_location, 'profile');
    assert.equal(h.db.path, loc.dbPath);
    assert.equal(h.db.ok, true);
    assert.deepEqual(h.warnings, []);
  } finally { sb.cleanup(); }
});

test('health never throws: a NUL byte in cwd becomes a warning (T8i)', () => {
  const sb = sandbox();
  try {
    for (const cwd of ['a\0b', path.join(sb.mkdir('n'), 'a\0b')]) {
      const h = health(cwd);
      assert.equal(h.project, null);
      assert.ok(h.warnings.length >= 1, JSON.stringify(h.warnings));
    }
  } finally { sb.cleanup(); }
});

test('health does not create a missing project database (T8j)', () => {
  const sb = sandbox();
  try {
    const dir = sb.mkdir('proj');
    sb.gitInit(dir);
    const loc = initProject(dir, { name: 'h', db: 'profile' });
    fs.rmSync(loc.dbPath);
    const h = health(dir);
    assert.equal(h.project?.id, loc.marker.id);
    assert.equal(h.db.ok, false);
    assert.ok(h.warnings.some((w) => /project database missing/.test(w)), JSON.stringify(h.warnings));
    assert.equal(fs.existsSync(loc.dbPath), false);
  } finally { sb.cleanup(); }
});

/** A sandbox with an installed copy's stub entry point and an empty work folder. */
function withEntry(fn: (io: ReturnType<typeof fakeIo>, entry: string) => void): void {
  const sb = sandbox();
  try {
    const io = fakeIo({ cwd: sb.mkdir('work') });
    const entry = stubPackage(io);
    fn(io, entry);
  } finally { sb.cleanup(); }
}

test('receipts is true once the PostToolUse hook is installed (spec 8)', () => withEntry((io, entry) => {
  assert.equal(health(io.cwd, { entry }).capabilities.receipts, false);
  planSetup({ skip: ['note', 'mcp'] }, io).apply();
  assert.equal(health(io.cwd, { entry }).capabilities.receipts, true);
}));

test('health warns about hook groups from an older setup (Review Focus 1)', () => withEntry((io, entry) => {
  const { settings } = claudePaths();
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, JSON.stringify(phase4a(entry)));
  const warn = (): string[] => health(io.cwd, { entry }).warnings.filter((w) => w.includes('run ekb setup --apply'));
  assert.deepEqual(warn(), ['EKB hooks in the Claude Code settings are from another version or install; run ekb setup --apply']);
  planSetup({ skip: ['note', 'mcp'] }, io).apply();
  assert.deepEqual(warn(), []);
}));

test('health warns when the installed skill is not this version\'s (Review Focus 1)', () => withEntry((io, entry) => {
  const warn = (): string[] => health(io.cwd, { entry }).warnings.filter((w) => w.includes('/ekb-integrate'));
  assert.deepEqual(warn(), []);
  planSetup({ skip: ['note', 'mcp'] }, io).apply();
  assert.deepEqual(warn(), []);
  const { file } = skillPaths(io.packageRoot);
  fs.writeFileSync(file, '---\nname: ekb-integrate\n---\nold text\n');
  assert.deepEqual(warn(), ["the /ekb-integrate skill in the Claude Code skills folder is not this version's; run ekb setup --apply"]);
  fs.writeFileSync(file, '---\nname: other\n---\nmine\n');
  assert.deepEqual(warn(), []);
}));

test('health reports capabilities.strict from the installed deny rules, as the hooks do (ruling S1)', () => {
  const sb = sandbox({ config: false });
  try {
    const settings = path.join(sb.claude, 'settings.json');
    fs.mkdirSync(sb.claude, { recursive: true });
    fs.mkdirSync(sb.home, { recursive: true });
    fs.writeFileSync(settings, JSON.stringify({ permissions: { deny: ['Bash(ekb review)'] } }));
    assert.equal(health(sb.mkdir('plain')).capabilities.strict, true, 'rules present');
    fs.writeFileSync(settings, '{}');
    fs.writeFileSync(path.join(sb.home, 'config.json'), JSON.stringify({ strict: true }));
    assert.equal(health(sb.mkdir('plain')).capabilities.strict, false, '{} (config.json does not count)');
    fs.rmSync(settings);
    fs.writeFileSync(path.join(sb.home, 'config.json'), JSON.stringify({ strict: false }));
    assert.equal(health(sb.mkdir('plain')).capabilities.strict, true, 'missing');
  } finally { sb.cleanup(); }
});
