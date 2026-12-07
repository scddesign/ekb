import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { openGlobalDb, openProjectDb } from '../../src/db/open.ts';
import { findProject, initProject } from '../../src/project/discover.ts';
import { insertEntry } from '../fixture.ts';
import { sandbox, tempDb } from '../helpers.ts';

function withDb(fn: (db: import('node:sqlite').DatabaseSync) => void): void {
  const t = tempDb();
  try { fn(t.db); } finally { t.cleanup(); }
}

function twoProjects(sb: ReturnType<typeof sandbox>) {
  const mk = (name: string) => {
    const dir = sb.mkdir(name);
    sb.gitInit(dir);
    initProject(dir, { name, db: 'profile' });
    return findProject(dir)!;
  };
  return [mk('a'), mk('b')] as const;
}

test('refs are unique within a database', () => withDb((db) => {
  insertEntry(db, { ref: 'STD-1', category: 'standard', status: 'proposed' });
  assert.throws(() => insertEntry(db, { ref: 'STD-1', category: 'standard', status: 'proposed' }), /UNIQUE constraint failed/);
}));

test('two projects are separate databases', () => {
  const sb = sandbox();
  try {
    const [a, b] = twoProjects(sb);
    const da = openProjectDb(a);
    const dbb = openProjectDb(b);
    insertEntry(da, { ref: 'KI-1' });
    insertEntry(dbb, { ref: 'KI-1' });
    assert.equal(da.prepare('SELECT count(*) AS c FROM entries').get()!.c, 1);
    assert.equal(dbb.prepare('SELECT count(*) AS c FROM entries').get()!.c, 1);
    assert.notEqual(da.prepare('SELECT project_id FROM meta').get()!.project_id, dbb.prepare('SELECT project_id FROM meta').get()!.project_id);
    da.close();
    dbb.close();
  } finally {
    sb.cleanup();
  }
});

test('swapped database file is refused', () => {
  const sb = sandbox();
  try {
    const [a, b] = twoProjects(sb);
    openProjectDb(a).close();
    openProjectDb(b).close();
    for (const sfx of ['-wal', '-shm']) {
      fs.rmSync(b.dbPath + sfx, { force: true });
      fs.rmSync(a.dbPath + sfx, { force: true });
    }
    fs.copyFileSync(a.dbPath, b.dbPath);
    assert.throws(() => openProjectDb(b), { code: 'PROJECT_MISMATCH' });
  } finally {
    sb.cleanup();
  }
});

test('global database is marked global', () => {
  const sb = sandbox();
  try {
    const g = openGlobalDb();
    assert.equal(g.prepare('SELECT scope FROM meta').get()!.scope, 'global');
    assert.ok(fs.existsSync(path.join(sb.home, 'global.db')));
    g.close();
    openGlobalDb().close();
  } finally {
    sb.cleanup();
  }
});

test('link has exactly one target', () => withDb((db) => {
  const a = insertEntry(db, { ref: 'KI-1' });
  const b = insertEntry(db, { ref: 'KI-2' });
  const ins = (to: string | null, g: string | null) => db.prepare(
    "INSERT INTO relationships (from_id,to_id,to_global_id,type,created_at,created_by) VALUES (?,?,?,'relates_to','2026-12-04T10:00:00.000Z','t')",
  ).run(a.id as string, to, g);
  assert.throws(() => ins(b.id as string, 'G1'), /CHECK constraint failed/);
  ins(null, 'G1');
}));

test('category must exist', () => withDb((db) => {
  assert.throws(() => insertEntry(db, { category: 'nope' }), /FOREIGN KEY constraint failed/);
}));

test('blocking must be boolean', () => withDb((db) => {
  assert.throws(() => insertEntry(db, { ext: '{"blocking":"yes"}' }), /CHECK constraint failed/);
  insertEntry(db, { ext: '{"blocking":true}' });
}));

test('timestamps must be ISO with Z', () => withDb((db) => {
  assert.throws(() => insertEntry(db, { created_at: '2026-12-04 10:00:00' }), /CHECK constraint failed/);
}));

test('seeds present', () => withDb((db) => {
  assert.equal(db.prepare('SELECT count(*) AS c FROM categories').get()!.c, 12);
  const q = db.prepare("SELECT requires_approval AS r FROM lifecycle_transitions WHERE category=? AND from_status='verified' AND to_status='closed'");
  assert.equal(q.get('security_finding')!.r, 'always');
  assert.equal(q.get('known_issue')!.r, 'never');
  assert.equal(db.prepare("SELECT system_only AS s FROM lifecycle_transitions WHERE category='risk' AND from_status='accepted' AND to_status='expired'").get()!.s, 1);
  assert.equal(db.prepare('SELECT count(*) AS c FROM lifecycle_transitions').get()!.c, (3 * 13 + 3) + 13 + 4 * 5 + 4 + (6 + 2 + 5));
}));

test('generated test suite column is indexed', () => withDb((db) => {
  const plan = db.prepare("EXPLAIN QUERY PLAN SELECT id FROM entries WHERE ext_test_suite='unit' AND category='test_precondition'").all();
  assert.match(plan.map((r) => String(r.detail)).join('\n'), /ix_entries_suite/);
}));
