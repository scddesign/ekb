import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { contentSha } from '../../src/db/contentSha.ts';
import { DatabaseSync } from 'node:sqlite';
import { openDb, openProjectDb } from '../../src/db/open.ts';
import { initProject } from '../../src/project/discover.ts';
import { backupDir, isSyncedPath } from '../../src/db/paths.ts';
import { nowIso } from '../../src/db/time.ts';
import { git, sandbox, tempDb } from '../helpers.ts';
import fs from 'node:fs';
import { EkbError } from '../../src/repo/errors.ts';

test('openDb sets WAL, foreign keys and busy timeout', () => {
  const t = tempDb();
  try {
    assert.equal(t.db.prepare('PRAGMA journal_mode').get()!.journal_mode, 'wal');
    assert.equal(t.db.prepare('PRAGMA foreign_keys').get()!.foreign_keys, 1);
    assert.equal(t.db.prepare('PRAGMA busy_timeout').get()!.timeout, 1000);
  } finally {
    t.cleanup();
  }
});

test('ekb_content_sha matches contentSha', () => {
  const t = tempDb();
  try {
    const row = t.db.prepare(
      "SELECT ekb_content_sha('risk','RISK-1','t','s','',NULL,'[]',NULL,'{}','[]','[]','[]',NULL,NULL) AS h",
    ).get()!;
    assert.equal(row.h, contentSha(['risk', 'RISK-1', 't', 's', '', null, '[]', null, '{}', '[]', '[]', '[]', null, null]));
  } finally {
    t.cleanup();
  }
});

test('nowIso format', () => {
  assert.match(nowIso(), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
});

test('refuses UNC and synced paths', () => {
  const sb = sandbox();
  try {
    const bad = [
      '\\\\server\\share\\ekb.db',
      '//server/share/ekb.db',
      path.join(sb.mkdir('OneDrive - Company/p'), '.ekb', 'ekb.db'),
      path.join(sb.mkdir('Dropbox/p'), '.ekb', 'ekb.db'),
    ];
    for (const f of bad) {
      assert.throws(() => openDb(f), { code: 'UNSAFE_DB_PATH' }, f);
    }
  } finally {
    sb.cleanup();
  }
});

test('isSyncedPath is not triggered by the temp folder', () => {
  const sb = sandbox();
  try {
    assert.equal(isSyncedPath(sb.mkdir('plain')), false);
  } finally {
    sb.cleanup();
  }
});

test('refuses a database git would commit', () => {
  const sb = sandbox();
  try {
    const dir = sb.mkdir('repo');
    sb.gitInit(dir);
    const file = path.join(dir, '.ekb', 'ekb.db');
    assert.throws(() => openDb(file), { code: 'UNSAFE_DB_PATH' });
    fs.writeFileSync(path.join(dir, '.gitignore'), '.ekb/\n');
    openDb(file).close();
    assert.equal(git(dir, 'status', '--porcelain').includes('.ekb'), false);
  } finally {
    sb.cleanup();
  }
});

test('isSyncedPath matches synced folder names in any letter case', () => {
  for (const p of ['/x/onedrive - company/p', '/x/DROPBOX/p', '/x/Google Drive/p', '/x/ICloudDrive/p']) {
    assert.equal(isSyncedPath(p), true, p);
  }
  assert.equal(isSyncedPath('/x/plain/p'), false);
});

test('a failed setup closes the handle and throws an EkbError', () => {
  const sb = sandbox();
  try {
    const file = path.join(sb.mkdir('garbage'), 'ekb.db');
    fs.writeFileSync(file, 'x'.repeat(4096));
    assert.throws(() => openDb(file), (e: unknown) => e instanceof EkbError);
    // On win32 an open SQLite handle blocks deletion, so this fails if the handle leaked.
    fs.rmSync(file);
  } finally {
    sb.cleanup();
  }
});

test('a second opener between the first opener\'s commits never sees a half-created database', () => {
  const sb = sandbox();
  const exec = DatabaseSync.prototype.exec;
  try {
    const root = sb.mkdir('proj');
    const loc = initProject(root, { name: 'first', db: 'local' });
    fs.rmSync(loc.dbPath);
    // The folder a pre-migration backup goes to exists, so the empty-folder check below can fail.
    fs.mkdirSync(backupDir(loc), { recursive: true });
    // Deterministic form of tests/concurrency/first-open: at every COMMIT the first opener makes, open the
    // database again from a second connection, as another process could at that moment.
    const seen: string[] = [];
    let observing = false;
    DatabaseSync.prototype.exec = function (this: DatabaseSync, sql: string) {
      exec.call(this, sql);
      if (observing || !/^\s*COMMIT\b/i.test(sql)) return;
      observing = true;
      try { openProjectDb(loc).close(); seen.push('ok'); } catch (e) { seen.push(e instanceof Error ? e.message : String(e)); } finally { observing = false; }
    };
    openProjectDb(loc).close();
    DatabaseSync.prototype.exec = exec;
    assert.ok(seen.length > 0, 'the first opener committed');
    assert.deepEqual(seen.filter((s) => s !== 'ok'), []);
    assert.deepEqual(fs.readdirSync(backupDir(loc)), [], 'no opener took a pre-migration backup');
  } finally {
    DatabaseSync.prototype.exec = exec;
    sb.cleanup();
  }
});
