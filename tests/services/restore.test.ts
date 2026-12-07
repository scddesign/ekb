import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { mock, test } from 'node:test';
import { verifyBackup } from '../../src/db/backup.ts';
import { openProjectDb } from '../../src/db/open.ts';
import { initProject, type ProjectLocation } from '../../src/project/discover.ts';
import { EkbError } from '../../src/repo/errors.ts';
import { backupNow, replaceLive, restoreBackup, verifyRestored } from '../../src/services/backup.ts';
import { ftsQuery } from '../../src/services/fts.ts';
import { cli, fakeIo } from '../cli/helpers.ts';
import { insertEntry, updateEntry } from '../fixture.ts';
import { sandbox } from '../helpers.ts';

type Sb = ReturnType<typeof sandbox>;

async function inSandbox(fn: (sb: Sb) => Promise<void>): Promise<void> {
  const sb = sandbox();
  try { await fn(sb); } finally { sb.cleanup(); }
}

const code = (c: string) => (err: unknown) => err instanceof EkbError && err.code === c;
const sha = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** A git project with two entries, the first updated once (two revisions). */
function project(sb: Sb, dir = 'proj'): ProjectLocation {
  const root = sb.mkdir(dir);
  sb.gitInit(root);
  const loc = initProject(root, { name: 'rs', db: 'local' });
  const db = openProjectDb(loc);
  try {
    const a = insertEntry(db, { title: 'Quartzite flange leaks' });
    insertEntry(db);
    updateEntry(db, a.id as string, { summary: 'changed once' });
  } finally { db.close(); }
  return loc;
}

/** Files beside the live database whose names start with it and carry the given marker. */
const beside = (loc: ProjectLocation, marker: string) =>
  fs.readdirSync(path.dirname(loc.dbPath)).filter((f) => f.startsWith(`${path.basename(loc.dbPath)}.${marker}`));

/** A copy of the backup for verifyRestored to work on, with fn's changes applied without EKB's triggers in the way. */
function tamperedCopy(sb: Sb, backup: string, sql: string): string {
  const copy = path.join(sb.mkdir('work'), 'copy.db');
  fs.copyFileSync(backup, copy);
  const db = new DatabaseSync(copy);
  try { db.exec(sql); } finally { db.close(); }
  return copy;
}

test('restore --to writes a new file and verifies it (spec 13)', () => inSandbox(async (sb) => {
  const loc = project(sb);
  const b = await backupNow(loc.root);
  const to = path.join(sb.mkdir("Zo\u00eb O'Brien out"), 'restored.db');
  const r = restoreBackup(b.file, to);
  assert.equal(r.ok, true, r.problems.join('; '));
  assert.equal(r.file, to);
  assert.ok(fs.existsSync(to));
  assert.deepEqual(r.counts, verifyBackup(b.file).counts);
  assert.equal(r.integrity, 'ok');
  assert.equal(r.meta?.project_id, loc.marker.id);
  assert.equal(r.fts.rebuilt, true);
  assert.equal(r.fts.integrity, 'ok');
  assert.equal(r.fts.probes, 2);
  assert.deepEqual(r.fts.misses, []);
  assert.deepEqual(r.revision_gaps, []);
  assert.equal(r.orphan_links, 0);
  assert.deepEqual(fs.readdirSync(path.dirname(to)), ['restored.db']);
}));

test('restore never writes in place (spec 9.2)', () => inSandbox(async (sb) => {
  const loc = project(sb);
  const b = await backupNow(loc.root);
  const before = sha(loc.dbPath);
  const other = path.join(sb.mkdir('out'), 'taken.db');
  fs.writeFileSync(other, 'keep me');
  for (const to of [other, loc.dbPath]) {
    const r = await cli(fakeIo({ cwd: loc.root }), 'restore', b.file, '--to', to, '--json');
    assert.equal(r.code, 1, r.stdout);
    assert.equal(r.json().error.code, 'VALIDATION');
  }
  assert.equal(fs.readFileSync(other, 'utf8'), 'keep me');
  assert.equal(sha(loc.dbPath), before);
  for (const argv of [[b.file], [b.file, '--to', other, '--replace-live'], ['--to', path.join(sb.mkdir('o2'), 'x.db')]]) {
    const r = await cli(fakeIo({ cwd: loc.root }), 'restore', ...argv, '--json');
    assert.equal(r.json().error.code, 'VALIDATION', argv.join(' '));
  }
}));

test('restore --to refuses a path with a stale -wal or -shm beside it (final review I6)', () => inSandbox(async (sb) => {
  const loc = project(sb);
  const b = await backupNow(loc.root);
  for (const sfx of ['-wal', '-shm']) {
    const to = path.join(sb.mkdir(`stale${sfx}`), 'ekb.db');
    fs.writeFileSync(to + sfx, 'foreign frames');
    assert.throws(() => restoreBackup(b.file, to), (e: unknown) => code('VALIDATION')(e) && (e as Error).message.includes(to + sfx));
    assert.equal(fs.existsSync(to), false);
    assert.equal(fs.existsSync(`${to}.partial`), false);
    assert.equal(fs.readFileSync(to + sfx, 'utf8'), 'foreign frames');
  }
}));

test('restore refuses a damaged backup (Review Focus 4)', () => inSandbox(async (sb) => {
  const loc = project(sb);
  const b = await backupNow(loc.root);
  const buf = fs.readFileSync(b.file);
  buf[buf.length - 100] = buf[buf.length - 100]! ^ 0xff;
  fs.writeFileSync(b.file, buf);
  const to = path.join(sb.mkdir('out'), 'restored.db');
  assert.throws(() => restoreBackup(b.file, to), code('BACKUP_INVALID'));
  const r = await cli(fakeIo({ cwd: loc.root }), 'restore', b.file, '--to', to, '--json');
  assert.equal(r.code, 1);
  assert.equal(r.json().error.code, 'BACKUP_INVALID');
  assert.match(r.json().error.message, /sha256 mismatch/);
  assert.deepEqual(fs.readdirSync(path.dirname(to)), []);
}));

test('verifyRestored reports a revision gap', () => inSandbox(async (sb) => {
  const loc = project(sb);
  const b = await backupNow(loc.root);
  const db = new DatabaseSync(b.file, { readOnly: true });
  const e = db.prepare('SELECT id, ref FROM entries WHERE revision = 2').get()!;
  db.close();
  const copy = tamperedCopy(sb, b.file,
    `DROP TRIGGER trg_revisions_no_delete; DELETE FROM revisions WHERE entry_id = '${String(e.id)}' AND revision = 1;`);
  const r = verifyRestored(copy);
  assert.equal(r.ok, false);
  assert.deepEqual(r.revision_gaps, [e.ref]);
  assert.match(r.problems.join('; '), new RegExp(`revision gaps: ${String(e.ref)}`));
}));

test('verifyRestored rebuilds the search index', () => inSandbox(async (sb) => {
  const loc = project(sb);
  const b = await backupNow(loc.root);
  const copy = tamperedCopy(sb, b.file, "INSERT INTO entries_fts(entries_fts) VALUES('delete-all');");
  const hits = () => {
    const db = new DatabaseSync(copy, { readOnly: true });
    try {
      return db.prepare('SELECT e.title FROM entries_fts JOIN entries e ON e.rid = entries_fts.rowid WHERE entries_fts MATCH ?')
        .all(ftsQuery('quartzite')).map((x) => x.title);
    } finally { db.close(); }
  };
  assert.deepEqual(hits(), []);
  const r = verifyRestored(copy);
  assert.equal(r.ok, true, r.problems.join('; '));
  assert.equal(r.fts.rebuilt, true);
  assert.deepEqual(hits(), ['Quartzite flange leaks']);
}));

test('verifyRestored refuses a backup from a newer EKB', () => inSandbox(async (sb) => {
  const loc = project(sb);
  const b = await backupNow(loc.root);
  const copy = tamperedCopy(sb, b.file,
    "INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (999, '999_future.sql', 'x', '2030-01-01T00:00:00.000Z');");
  const r = verifyRestored(copy);
  assert.equal(r.ok, false);
  assert.equal(r.schema_version, 999);
  assert.match(r.problems.join('; '), /backup is from a newer EKB/);
}));

test('--replace-live refuses another project\'s backup (Review Focus 4)', () => inSandbox(async (sb) => {
  const loc = project(sb);
  const other = project(sb, 'other');
  const b = await backupNow(other.root);
  const before = sha(loc.dbPath);
  assert.throws(() => replaceLive(loc.root, b.file), code('PROJECT_MISMATCH'));
  const r = await cli(fakeIo({ cwd: loc.root }), 'restore', b.file, '--replace-live', '--json');
  assert.equal(r.json().error.code, 'PROJECT_MISMATCH');
  assert.equal(sha(loc.dbPath), before);
  assert.deepEqual(beside(loc, 'restoring'), []);
  assert.deepEqual(beside(loc, 'replaced'), []);
}));

test('O1: --replace-live is one step, states what it replaces, keeps the replaced database and audits (spec 12)', () => inSandbox(async (sb) => {
  const loc = project(sb);
  const b = await backupNow(loc.root);
  const db = openProjectDb(loc);
  try { insertEntry(db, { title: 'Written after the backup' }); } finally { db.close(); }
  const r = await cli(fakeIo({ cwd: loc.root }), 'restore', b.file, '--replace-live', '--json');
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.ok(r.stderr.includes(`Restore ${b.file} over ${loc.dbPath}`), r.stderr);
  const out = r.json();
  assert.equal(out.live, loc.dbPath);
  assert.equal(out.report.ok, true);
  assert.match(path.basename(out.replaced_file), /^ekb\.db\.replaced-\d{8}T\d{9}Z$/);
  assert.deepEqual(beside(loc, 'replaced'), [path.basename(out.replaced_file)]);
  assert.deepEqual(beside(loc, 'restoring'), []);
  const old = new DatabaseSync(out.replaced_file, { readOnly: true });
  try { assert.equal(old.prepare('SELECT count(*) AS n FROM entries').get()!.n, 3); } finally { old.close(); }
  const live = new DatabaseSync(loc.dbPath, { readOnly: true });
  try {
    assert.equal(live.prepare('SELECT count(*) AS n FROM entries').get()!.n, 2);
    const rows = live.prepare("SELECT channel, detail FROM audit_events WHERE action = 'restore'").all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.channel, 'cli');
    assert.deepEqual(JSON.parse(String(rows[0]!.detail)), { file: b.file, sha256: b.sha256, replaced_file: out.replaced_file });
  } finally { live.close(); }
}));

test('--replace-live with no live database restores it and replaces nothing', () => inSandbox(async (sb) => {
  const loc = project(sb);
  const b = await backupNow(loc.root);
  fs.rmSync(loc.dbPath);
  const r = replaceLive(loc.root, b.file);
  assert.equal(r.replaced_file, null);
  assert.equal(r.report.ok, true);
  assert.ok(fs.existsSync(loc.dbPath));
}));

test('--replace-live with the live database open elsewhere is BUSY and changes nothing (Review Focus 5)',
  { skip: process.platform !== 'win32' }, () => inSandbox(async (sb) => {
    const loc = project(sb);
    const b = await backupNow(loc.root);
    const held = new DatabaseSync(loc.dbPath);
    try {
      held.prepare('SELECT count(*) FROM entries').get();
      const before = sha(loc.dbPath);
      assert.throws(() => replaceLive(loc.root, b.file), (e: unknown) => code('BUSY')(e)
        && (e as EkbError).hint === 'close the Claude Code sessions using this project and retry');
      assert.equal(sha(loc.dbPath), before);
      assert.deepEqual(beside(loc, 'restoring'), []);
      assert.deepEqual(beside(loc, 'replaced'), []);
      assert.equal(held.prepare('SELECT count(*) AS n FROM entries').get()!.n, 2);
    } finally { held.close(); }
  }));

test('--replace-live that fails after the move puts the live database back (Review Focus 5)', () => inSandbox(async (sb) => {
  const loc = project(sb);
  const b = await backupNow(loc.root);
  const before = sha(loc.dbPath);
  // Opening the restored file is the last step; with .ekb/ no longer ignored, git would track it and the open refuses.
  fs.rmSync(path.join(loc.root, '.gitignore'));
  assert.throws(() => replaceLive(loc.root, b.file), code('UNSAFE_DB_PATH'));
  assert.equal(sha(loc.dbPath), before);
  assert.deepEqual(beside(loc, 'restoring'), []);
  assert.deepEqual(beside(loc, 'replaced'), []);
}));

test('--replace-live whose undo fails says where the replaced database is (final review M6)', () => inSandbox(async (sb) => {
  const loc = project(sb);
  const b = await backupNow(loc.root);
  fs.rmSync(path.join(loc.root, '.gitignore'));
  // The undo's first step moves the restored file off the live path; make it fail.
  const realRename = fs.renameSync;
  const rename = mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(from) === loc.dbPath && String(to) === `${loc.dbPath}.restoring`) throw new Error('undo refused');
    realRename(from, to);
  });
  try {
    assert.throws(() => replaceLive(loc.root, b.file), (e: unknown) => {
      const [aside] = beside(loc, 'replaced');
      return code('UNSAFE_DB_PATH')(e) && aside !== undefined
        && (e as Error).message.includes(`the replaced database is at ${path.join(path.dirname(loc.dbPath), aside)}`);
    });
  } finally { rename.mock.restore(); }
}));
