import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { openProjectDb } from '../../src/db/open.ts';
import { profileDir } from '../../src/db/paths.ts';
import { ensureProject, findProject, findRetired, initProject } from '../../src/project/discover.ts';
import { forgetProject, knownProjects } from '../../src/project/known.ts';
import { git, sandbox } from '../helpers.ts';

const same = (a: string, b: string) => assert.equal(path.resolve(a).toLowerCase(), path.resolve(b).toLowerCase());

test('plain folder: init then find from a nested subfolder', () => {
  const sb = sandbox();
  try {
    const p = sb.mkdir('p');
    const loc = initProject(p, { name: 'Plans' });
    const marker = JSON.parse(fs.readFileSync(path.join(p, '.ekb', 'project.json'), 'utf8'));
    assert.equal(marker.db, 'local');
    assert.match(marker.id, /^plans-[a-z2-7]{6}$/);
    assert.equal(loc.marker.id, marker.id);
    const found = findProject(sb.mkdir('p/a/b'))!;
    same(found.root, p);
    same(found.dbPath, path.join(p, '.ekb', 'ekb.db'));
  } finally {
    sb.cleanup();
  }
});

test('git repo: init git-ignores .ekb', () => {
  const sb = sandbox();
  try {
    const p = sb.mkdir('repo');
    sb.gitInit(p);
    initProject(p, { name: 'Repo' });
    assert.ok(fs.readFileSync(path.join(p, '.gitignore'), 'utf8').split('\n').includes('.ekb/'));
    assert.equal(git(p, 'status', '--porcelain').includes('.ekb'), false);
    assert.throws(() => initProject(p, { name: 'Repo' }), { code: 'ALREADY_INITIALIZED' });
  } finally {
    sb.cleanup();
  }
});

test('existing .gitignore line is not duplicated', () => {
  const sb = sandbox();
  try {
    const p = sb.mkdir('repo');
    sb.gitInit(p);
    const gi = path.join(p, '.gitignore');
    fs.writeFileSync(gi, 'node_modules/\n.ekb/\n');
    const before = fs.readFileSync(gi);
    initProject(p, { name: 'Repo' });
    assert.deepEqual(fs.readFileSync(gi), before);
  } finally {
    sb.cleanup();
  }
});

test('worktree resolves to the main checkout', () => {
  const sb = sandbox();
  try {
    const main = sb.mkdir('main');
    sb.gitInit(main);
    fs.writeFileSync(path.join(main, 'f.txt'), 'x');
    git(main, 'add', '.');
    git(main, 'commit', '-q', '-m', 'init');
    initProject(main, { name: 'Main' });
    const wt = path.join(path.dirname(main), 'wt');
    git(main, 'worktree', 'add', '-q', wt);
    fs.mkdirSync(path.join(wt, 'src'));
    same(findProject(path.join(wt, 'src'))!.root, main);
  } finally {
    sb.cleanup();
  }
});

test('synced folder gets a profile database', () => {
  const sb = sandbox();
  try {
    const p = sb.mkdir('OneDrive - Company/notes');
    const loc = initProject(p, { name: 'Notes' });
    assert.equal(loc.marker.db, 'profile');
    same(loc.dbPath, path.join(sb.home, 'projects', loc.marker.id, 'ekb.db'));
    const q = sb.mkdir('OneDrive - Company/other');
    assert.throws(() => initProject(q, { name: 'Other', db: 'local' }), { code: 'UNSAFE_DB_PATH' });
  } finally {
    sb.cleanup();
  }
});

test('no marker returns null', () => {
  const sb = sandbox();
  try {
    assert.equal(findProject(sb.mkdir('empty'), { home: sb.mkdir('h') }), null);
  } finally {
    sb.cleanup();
  }
});

test('stops at the home folder', () => {
  const sb = sandbox();
  try {
    const parent = sb.mkdir('parent');
    initProject(parent, { name: 'Parent' });
    const home = sb.mkdir('parent/home');
    const cwd = sb.mkdir('parent/home/work');
    assert.equal(findProject(cwd, { home }), null);
    same(findProject(cwd, { home: parent })!.root, parent);
  } finally {
    sb.cleanup();
  }
});

test('submodule resolves to its own toplevel', () => {
  const sb = sandbox();
  try {
    const sub = sb.mkdir('sub');
    sb.gitInit(sub);
    fs.writeFileSync(path.join(sub, 'f.txt'), 'x');
    git(sub, 'add', '.');
    git(sub, 'commit', '-q', '-m', 'init');
    const sup = sb.mkdir('super');
    sb.gitInit(sup);
    git(sup, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'mod');
    const mod = path.join(sup, 'mod');
    same(initProject(mod, { name: 'Mod' }).root, mod);
    same(findProject(mod)!.root, mod);
  } finally {
    sb.cleanup();
  }
});

test('invalid markers throw INVALID_MARKER', () => {
  const sb = sandbox();
  try {
    const cases = [
      '{"id":"../../x","name":"n","db":"profile"}',
      '{not json',
      '{"id":"n-abcdef","name":"n","db":"other"}',
      '{"id":"n-abcdef","name":5,"db":"local"}',
      '{"id":"n-abcdef","name":"n","db":"local","allow_synced":"yes"}',
    ];
    cases.forEach((body, i) => {
      const p = sb.mkdir(`bad${i}`);
      fs.mkdirSync(path.join(p, '.ekb'));
      fs.writeFileSync(path.join(p, '.ekb', 'project.json'), body);
      assert.throws(() => findProject(p, { home: p }), { code: 'INVALID_MARKER' }, body);
    });
  } finally {
    sb.cleanup();
  }
});

test('initProject ids always satisfy the marker regex', () => {
  const sb = sandbox();
  try {
    ['Plans 2', '!!!', '  ', 'A--b__c'].forEach((name, i) => {
      const loc = initProject(sb.mkdir(`n${i}`), { name });
      assert.match(loc.marker.id, /^[a-z0-9]+(-[a-z0-9]+)*-[a-z2-7]{6}$/);
    });
  } finally {
    sb.cleanup();
  }
});

test('force-initialized local project in a synced folder can be opened; a plain marker there cannot', () => {
  const sb = sandbox();
  try {
    const p = sb.mkdir('OneDrive - Company/p');
    const loc = initProject(p, { name: 'Forced', db: 'local', force: true });
    assert.equal(loc.marker.allow_synced, true);
    openProjectDb(findProject(p)!).close();

    const q = sb.mkdir('OneDrive - Company/q');
    fs.mkdirSync(path.join(q, '.ekb'));
    fs.writeFileSync(path.join(q, '.ekb', 'project.json'), '{"id":"q-abcdef","name":"q","db":"local"}');
    assert.throws(() => openProjectDb(findProject(q)!), { code: 'UNSAFE_DB_PATH' });
  } finally {
    sb.cleanup();
  }
});

test('initProject creates the database (handoff)', () => {
  const sb = sandbox();
  try {
    const p = sb.mkdir('p');
    const loc = initProject(p, { name: 'Made' });
    assert.ok(fs.existsSync(loc.dbPath));
    assert.ok(fs.existsSync(path.join(p, '.ekb', 'project.json')));
    const db = openProjectDb(loc);
    try {
      assert.equal((db.prepare('SELECT project_id FROM meta').get() as { project_id: string }).project_id, loc.marker.id);
    } finally { db.close(); }
    assert.throws(() => initProject(p, { name: 'Made' }), { code: 'ALREADY_INITIALIZED' });
  } finally { sb.cleanup(); }
});

test('initProject name defaults to the root folder name', () => {
  const sb = sandbox();
  try {
    const p = sb.mkdir('my-folder');
    assert.equal(initProject(p, {}).marker.name, 'my-folder');
  } finally { sb.cleanup(); }
});

test('initProject leaves no marker when the database cannot be created', () => {
  const sb = sandbox();
  try {
    const p = sb.mkdir('p');
    fs.mkdirSync(path.join(p, '.ekb', 'ekb.db'), { recursive: true });
    assert.throws(() => initProject(p, { name: 'Bad' }));
    assert.equal(fs.existsSync(path.join(p, '.ekb', 'project.json')), false);
  } finally { sb.cleanup(); }
});

test('ensureProject brings a retired project back with its id and database (ruling 12)', () => {
  const sb = sandbox();
  try {
    const p = sb.mkdir('p');
    const first = ensureProject(p, { name: 'Ret' });
    assert.equal(first.state, 'created');
    const ekb = path.join(p, '.ekb');
    fs.renameSync(path.join(ekb, 'project.json'), path.join(ekb, 'project.retired.json'));
    assert.equal(findProject(p), null);
    same(findRetired(p)!.root, p);
    const back = ensureProject(p, {});
    assert.equal(back.state, 'reactivated');
    assert.equal(back.loc.marker.id, first.loc.marker.id);
    assert.equal(back.loc.dbPath, first.loc.dbPath);
    assert.ok(fs.existsSync(path.join(ekb, 'project.json')));
    assert.equal(fs.existsSync(path.join(ekb, 'project.retired.json')), false);
    assert.equal(ensureProject(p, {}).state, 'existing');
  } finally { sb.cleanup(); }
});

test('initProject takes an id and a seed (ruling 18)', () => {
  const sb = sandbox();
  try {
    const p = sb.mkdir('p');
    assert.equal(initProject(p, { name: 'Seeded', id: 'given-abcdef', seed: (db) => { db.exec('SELECT 1'); } }).marker.id, 'given-abcdef');
    assert.equal(JSON.parse(fs.readFileSync(path.join(p, '.ekb', 'project.json'), 'utf8')).id, 'given-abcdef');

    const q = sb.mkdir('q');
    assert.throws(() => initProject(q, { name: 'Q', seed: () => { throw new Error('seed failed'); } }), /seed failed/);
    for (const f of ['project.json', 'ekb.db', 'ekb.db-wal', 'ekb.db-shm']) assert.equal(fs.existsSync(path.join(q, '.ekb', f)), false, f);

    assert.throws(() => initProject(sb.mkdir('r'), { name: 'R', id: 'Bad Id' }), { code: 'VALIDATION' });
  } finally { sb.cleanup(); }
});

test('init remembers the project (ruling 14)', () => {
  const sb = sandbox();
  try {
    assert.deepEqual(knownProjects(), []);
    const p = sb.mkdir('p');
    const { loc } = ensureProject(p, { name: 'Known' });
    ensureProject(p, {});
    assert.deepEqual(knownProjects(), [{ id: loc.marker.id, root: loc.root }]);
    forgetProject(loc.marker.id);
    assert.deepEqual(knownProjects(), []);
    fs.writeFileSync(path.join(profileDir(), 'projects.json'), '{ not json');
    assert.deepEqual(knownProjects(), []);
  } finally { sb.cleanup(); }
});

test('init in a subfolder of a retired project reactivates it, no nested project (ruling 12)', () => {
  const sb = sandbox();
  try {
    const p = sb.mkdir('p');
    const first = ensureProject(p, { name: 'Ret' });
    fs.renameSync(path.join(p, '.ekb', 'project.json'), path.join(p, '.ekb', 'project.retired.json'));
    const sub = sb.mkdir('p/a/b');
    const back = ensureProject(sub, {});
    assert.equal(back.state, 'reactivated');
    assert.equal(back.loc.marker.id, first.loc.marker.id);
    assert.equal(fs.existsSync(path.join(sub, '.ekb')), false);
  } finally { sb.cleanup(); }
});
