import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { backupName, verifyBackup } from '../../src/db/backup.ts';
import { schemaVersion } from '../../src/db/migrate.ts';
import { openGlobalDb, openProjectDb } from '../../src/db/open.ts';
import { initProject, type ProjectLocation } from '../../src/project/discover.ts';
import { globalDbPath } from '../../src/db/paths.ts';
import { backupNow, dailyBackup } from '../../src/services/backup.ts';
import { health } from '../../src/services/health.ts';
import { insertEntry, updateEntry } from '../fixture.ts';
import { databaseAt, sandbox } from '../helpers.ts';

type Sb = ReturnType<typeof sandbox>;

async function inSandbox(fn: (sb: Sb) => Promise<void>): Promise<void> {
  const sb = sandbox();
  try { await fn(sb); } finally { sb.cleanup(); }
}

/** A git project with n entries. */
function project(sb: Sb, dir = 'proj', db: 'local' | 'profile' = 'local', n = 2): ProjectLocation {
  const root = sb.mkdir(dir);
  sb.gitInit(root);
  const loc = initProject(root, { name: 'bk', db });
  const conn = openProjectDb(loc);
  try { for (let i = 0; i < n; i++) insertEntry(conn); } finally { conn.close(); }
  return loc;
}

/** A project at schema version 1, in a folder whose name holds a space, an apostrophe and a non-ASCII letter. */
function v1Project(sb: Sb): ProjectLocation {
  const root = sb.mkdir("Zo\u00eb O'Brien proj");
  sb.gitInit(root);
  const loc: ProjectLocation = { root, marker: { id: 'upgrade-test-abcdef', name: 'up', db: 'local' }, dbPath: path.join(root, '.ekb', 'ekb.db') };
  fs.mkdirSync(path.join(root, '.ekb'));
  fs.writeFileSync(path.join(root, '.gitignore'), '.ekb/\n');
  fs.writeFileSync(path.join(root, '.ekb', 'project.json'), JSON.stringify(loc.marker));
  databaseAt(1, loc.dbPath, loc.marker.id, 'up');
  return loc;
}

/** A stand-in backup file with a sidecar, for retention tests that never open it. */
function fakeBackup(dir: string, name: string, sidecar = true): string {
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, name);
  fs.writeFileSync(f, 'x');
  if (sidecar) fs.writeFileSync(`${f}.sha256`, `${'0'.repeat(64)}  ${name}\n`);
  return f;
}

const sha = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const count = (file: string, sql: string) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return Number(Object.values(db.prepare(sql).get()!)[0]); } finally { db.close(); }
};
/** The detail of every backup audit row, oldest first. */
const auditDetails = (file: string): Record<string, unknown>[] => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare("SELECT detail FROM audit_events WHERE action = 'backup' ORDER BY id").all()
      .map((r) => JSON.parse(String(r.detail)) as Record<string, unknown>);
  } finally { db.close(); }
};
const NAME = (id: string) => new RegExp(`^${id}-\\d{8}T\\d{9}Z\\.db$`);

test('backup writes a verified copy and a sha256 sidecar (spec 13)', () => inSandbox(async (sb) => {
  const loc = project(sb);
  const r = await backupNow(loc.root);
  assert.equal(path.dirname(r.file), path.join(loc.root, '.ekb', 'backups'));
  const name = path.basename(r.file);
  assert.match(name, NAME(loc.marker.id));
  assert.equal(r.sha256, sha(r.file));
  assert.equal(r.bytes, fs.statSync(r.file).size);
  assert.equal(r.copied_to, null);
  assert.deepEqual(r.pruned, []);
  assert.equal(fs.readFileSync(`${r.file}.sha256`, 'utf8'), `${r.sha256}  ${name}\n`);
  const v = verifyBackup(r.file);
  assert.equal(v.ok, true, v.problems.join('; '));
  assert.equal(v.sidecar, 'match');
  assert.equal(v.integrity, 'ok');
  assert.deepEqual(v.meta, { scope: 'project', project_id: loc.marker.id, name: 'bk' });
  assert.equal(v.schema_version, 3);
  assert.equal(v.counts!.entries, count(loc.dbPath, 'SELECT count(*) FROM entries'));
  assert.equal(v.counts!.entries, 2);
  // Only the backup and its sidecar: no -wal, -shm or .partial left behind.
  assert.deepEqual(fs.readdirSync(path.dirname(r.file)).sort(), [name, `${name}.sha256`]);
  const audit = count(loc.dbPath, `SELECT count(*) FROM audit_events WHERE action = 'backup'
    AND json_extract(detail, '$.file') = '${r.file.replaceAll("'", "''")}' AND json_extract(detail, '$.sha256') = '${r.sha256}'`);
  assert.equal(audit, 1);
}));

test("backupNow audits on the caller's channel (spec 13)", () => inSandbox(async (sb) => {
  const loc = project(sb);
  await backupNow(loc.root, { channel: 'hook' });
  await backupNow(loc.root);
  const rows = count(loc.dbPath, "SELECT count(*) FROM audit_events WHERE action = 'backup' AND channel = 'hook'");
  assert.equal(rows, 1);
  assert.equal(count(loc.dbPath, "SELECT count(*) FROM audit_events WHERE action = 'backup' AND channel = 'cli'"), 1);
}));

test('dailyBackup writes at most one backup a day per database (spec 13)', () => inSandbox(async (sb) => {
  const loc = project(sb);
  openGlobalDb().close();
  const files = (d: string) => fs.readdirSync(d).filter((f) => f.endsWith('.db'));
  const dirs = [path.join(loc.root, '.ekb', 'backups'), path.join(sb.home, 'backups', 'global')];
  const now = new Date();
  const first = await dailyBackup(loc.root, now);
  assert.equal(first.written.length, 2);
  assert.deepEqual(first.problems, []);
  assert.deepEqual(dirs.map((d) => files(d).length), [1, 1]);
  assert.deepEqual((await dailyBackup(loc.root, now)).written, []);
  const later = await dailyBackup(loc.root, new Date(now.getTime() + 25 * 3_600_000));
  assert.equal(later.written.length, 2);
  assert.deepEqual(dirs.map((d) => files(d).length), [2, 2]);
}));

test('dailyBackup skips a disabled or missing global database', () => inSandbox(async (sb) => {
  const loc = project(sb);
  openGlobalDb().close();
  fs.writeFileSync(path.join(sb.home, 'config.json'), JSON.stringify({ global: { enabled: false } }));
  const r = await dailyBackup(loc.root);
  assert.equal(r.written.length, 1);
  assert.ok(r.written[0]!.startsWith(loc.root));
  assert.deepEqual(r.problems, []);
  fs.rmSync(path.join(sb.home, 'config.json'));
  fs.rmSync(path.join(sb.home, 'backups'), { recursive: true, force: true });
  fs.rmSync(globalDbPath(), { force: true });
  assert.deepEqual((await dailyBackup(loc.root, new Date(Date.now() + 48 * 3_600_000))).problems, []);
}));

test('a future-stamped backup or one without a sidecar does not stop the daily backup (final review I3)', () => inSandbox(async (sb) => {
  const loc = project(sb);
  const dir = path.join(loc.root, '.ekb', 'backups');
  const now = new Date();
  fakeBackup(dir, `${loc.marker.id}-20991231T000000000Z.db`);
  const future = await dailyBackup(loc.root, now);
  assert.deepEqual(future.problems, []);
  assert.equal(future.written.filter((f) => f.startsWith(loc.root)).length, 1);
  fs.rmSync(dir, { recursive: true });
  fakeBackup(dir, backupName(loc.marker.id, new Date(now.getTime() - 3_600_000)), false);
  const bare = await dailyBackup(loc.root, now);
  assert.equal(bare.written.filter((f) => f.startsWith(loc.root)).length, 1);
}));

test('a global database that opens degraded is reported, not skipped (final review M3)', () => inSandbox(async (sb) => {
  const loc = project(sb);
  fs.mkdirSync(path.dirname(globalDbPath()), { recursive: true });
  // A project database at the global path: readable, but it fails the open (PROJECT_MISMATCH), so it is degraded.
  fs.copyFileSync(loc.dbPath, globalDbPath());
  const r = await dailyBackup(loc.root);
  assert.equal(r.problems.length, 1, r.problems.join('; '));
  assert.match(r.problems[0]!, /global/i);
}));

test('a profile-database project backs up into its own folder (D12)', () => inSandbox(async (sb) => {
  const loc = project(sb, 'proj', 'profile');
  assert.ok(loc.dbPath.startsWith(sb.home));
  const r = await backupNow(loc.root);
  assert.equal(path.dirname(r.file), path.join(loc.root, '.ekb', 'backups'));
  assert.equal(verifyBackup(r.file).ok, true);
}));

test('the global database backs up to <profile>/backups/global (spec 13)', () => inSandbox(async (sb) => {
  openGlobalDb().close();
  const r = await backupNow(sb.mkdir('anywhere'), { scope: 'global' });
  assert.equal(path.dirname(r.file), path.join(sb.home, 'backups', 'global'));
  assert.match(path.basename(r.file), NAME('global'));
  const v = verifyBackup(r.file);
  assert.equal(v.ok, true, v.problems.join('; '));
  assert.equal(v.meta!.scope, 'global');
}));

test('a backup taken while another connection writes is consistent (Review Focus 5)', () => inSandbox(async (sb) => {
  const loc = project(sb, 'proj', 'local', 20);
  const writer = openProjectDb(loc);
  const ids = writer.prepare('SELECT id FROM entries').all().map((r) => String(r.id));
  let writes = 0;
  const timer = setInterval(() => { updateEntry(writer, ids[writes % ids.length]!, { title: `write ${writes}` }); writes++; }, 1);
  let r;
  try { r = await backupNow(loc.root); } finally { clearInterval(timer); writer.close(); }
  const v = verifyBackup(r.file);
  assert.equal(v.ok, true, v.problems.join('; '));
  const bad = count(r.file, `SELECT count(*) FROM entries e
    WHERE e.revision <> (SELECT count(*) FROM revisions r WHERE r.entry_id = e.id)`);
  assert.equal(bad, 0);
  assert.ok(writes > 0, 'the writer ran during the test');
}));

test('retention keeps the newest 14 and every pre-migration backup (spec 13)', () => inSandbox(async (sb) => {
  const loc = project(sb);
  const dir = path.join(loc.root, '.ekb', 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const pre = path.join(dir, backupName(loc.marker.id, new Date('2020-01-01T00:00:00Z'), 1));
  fs.writeFileSync(pre, 'x');
  const t0 = Date.parse('2026-12-01T00:00:00.000Z');
  const results = [];
  for (let i = 0; i < 16; i++) results.push(await backupNow(loc.root, { at: new Date(t0 + i * 1000) }));
  const files = results.map((x) => x.file);
  assert.deepEqual(results.flatMap((x) => x.pruned).sort(), files.slice(0, 2).sort());
  for (const f of files.slice(0, 2)) {
    assert.equal(fs.existsSync(f), false);
    assert.equal(fs.existsSync(`${f}.sha256`), false);
  }
  for (const f of files.slice(2)) assert.ok(fs.existsSync(f) && fs.existsSync(`${f}.sha256`), f);
  assert.ok(fs.existsSync(pre));
  assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith('.db')).length, 15);
}));

test('backup.copyTo gets a second verified copy (D9)', () => inSandbox(async (sb) => {
  const loc = project(sb);
  const copyTo = sb.mkdir('offsite');
  fs.mkdirSync(sb.home, { recursive: true });
  fs.writeFileSync(path.join(sb.home, 'config.json'), JSON.stringify({ backup: { copyTo } }));
  const r = await backupNow(loc.root);
  const copy = path.join(copyTo, loc.marker.id, path.basename(r.file));
  assert.equal(r.copied_to, copy);
  assert.ok(fs.existsSync(`${copy}.sha256`));
  const v = verifyBackup(copy);
  assert.equal(v.ok, true, v.problems.join('; '));
  assert.equal(v.sidecar, 'match');
  assert.deepEqual(auditDetails(loc.dbPath), [{ file: r.file, sha256: r.sha256, copied_to: copy }]);
}));

test("backup --to a folder with a space, an apostrophe and a non-ASCII letter (Review Focus 3)", () => inSandbox(async (sb) => {
  const loc = project(sb);
  const to = path.join(sb.mkdir('out'), "Zo\u00eb O'Brien backups");
  const t0 = Date.parse('2026-12-01T00:00:00.000Z');
  const files = [];
  for (let i = 0; i < 16; i++) {
    const r = await backupNow(loc.root, { to, at: new Date(t0 + i * 1000) });
    assert.deepEqual(r.pruned, []);
    files.push(r.file);
  }
  assert.equal(path.dirname(files[0]!), to);
  for (const f of files) assert.ok(fs.existsSync(f), f);
  assert.equal(verifyBackup(files[15]!).ok, true);
}));

test('verify reports a damaged file, a missing sidecar and a non-database (Review Focus 4)', () => inSandbox(async (sb) => {
  const loc = project(sb);
  const r = await backupNow(loc.root);
  const buf = fs.readFileSync(r.file);
  const damaged = path.join(path.dirname(r.file), 'damaged.db');
  buf[buf.length - 100] = buf[buf.length - 100]! ^ 0xff;
  fs.writeFileSync(damaged, buf);
  fs.copyFileSync(`${r.file}.sha256`, `${damaged}.sha256`);
  const d = verifyBackup(damaged);
  assert.equal(d.ok, false);
  assert.equal(d.sidecar, 'mismatch');
  assert.ok(d.problems.includes('sha256 mismatch'), d.problems.join('; '));

  fs.rmSync(`${r.file}.sha256`);
  const m = verifyBackup(r.file);
  assert.equal(m.ok, true, m.problems.join('; '));
  assert.equal(m.sidecar, 'missing');
  assert.equal(m.warnings.length, 1);

  const text = path.join(path.dirname(r.file), 'notes.db');
  fs.writeFileSync(text, 'these are some notes, not a database\n'.repeat(20));
  const t = verifyBackup(text);
  assert.equal(t.ok, false);
  assert.ok(t.problems.includes('not a database'), t.problems.join('; '));
  assert.equal(t.meta, null);
  assert.equal(t.counts, null);
}));

test('the first open after an upgrade backs up, then migrates (spec 9.1, 13)', () => inSandbox(async (sb) => {
  const loc = v1Project(sb);
  const { root, marker: { id } } = loc;
  const db = openProjectDb(loc);
  try { assert.equal(schemaVersion(db), 3); } finally { db.close(); }
  const dir = path.join(root, '.ekb', 'backups');
  const pre = fs.readdirSync(dir).filter((f) => new RegExp(`^${id}-premigrate-v1-\\d{8}T\\d{9}Z-\\d+\\.db$`).test(f));
  assert.equal(pre.length, 1);
  const v = verifyBackup(path.join(dir, pre[0]!));
  assert.equal(v.ok, true, v.problems.join('; '));
  assert.equal(v.sidecar, 'match');
  assert.equal(v.schema_version, 1);
  // A second open has nothing to migrate and makes no backup.
  openProjectDb(loc).close();
  assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith('.db')).length, 1);

  const fresh = project(sb, 'fresh');
  assert.equal(fs.existsSync(path.join(fresh.root, '.ekb', 'backups')), false);
}));

test('health.last_backup names the newest backup', () => inSandbox(async (sb) => {
  const loc = project(sb);
  assert.equal(health(loc.root).last_backup, null);
  const at = new Date('2026-12-01T10:20:30.456Z');
  await backupNow(loc.root, { at: new Date(at.getTime() - 5000) });
  const r = await backupNow(loc.root, { at });
  assert.deepEqual(health(loc.root).last_backup, { file: r.file, at: at.toISOString() });
}));

test('retention never deletes the backup just written, even when it sorts oldest (T8b)', () => inSandbox(async (sb) => {
  const loc = project(sb);
  const dir = path.join(loc.root, '.ekb', 'backups');
  const t0 = Date.parse('2026-12-01T00:00:00.000Z');
  for (let i = 0; i < 14; i++) fakeBackup(dir, backupName(loc.marker.id, new Date(t0 + i * 1000)));
  // A clock moved back: the new stamp is older than all 14.
  const r = await backupNow(loc.root, { at: new Date(t0 - 60_000) });
  assert.ok(fs.existsSync(r.file) && fs.existsSync(`${r.file}.sha256`), 'the new backup survives');
  assert.equal(r.pruned.includes(r.file), false);
  assert.equal(verifyBackup(r.file).ok, true);
}));

test('retention deletes only backups that have a sidecar (T8b)', () => inSandbox(async (sb) => {
  const loc = project(sb);
  const dir = path.join(loc.root, '.ekb', 'backups');
  const orphan = fakeBackup(dir, backupName(loc.marker.id, new Date('2020-01-01T00:00:00.000Z')), false);
  const t0 = Date.parse('2026-12-01T00:00:00.000Z');
  for (let i = 0; i < 14; i++) fakeBackup(dir, backupName(loc.marker.id, new Date(t0 + i * 1000)));
  const r = await backupNow(loc.root, { at: new Date(t0 + 60_000) });
  assert.ok(fs.existsSync(orphan), 'a name-matching file with no sidecar is kept');
  assert.equal(r.pruned.includes(orphan), false);
  assert.deepEqual(r.pruned, [path.join(dir, backupName(loc.marker.id, new Date(t0)))]);
}));

test('a failed sidecar write removes the backup and is BACKUP_FAILED (T8b)', () => inSandbox(async (sb) => {
  const loc = project(sb);
  const at = new Date('2026-12-01T00:00:00.000Z');
  const file = path.join(loc.root, '.ekb', 'backups', backupName(loc.marker.id, at));
  fs.mkdirSync(`${file}.sha256`, { recursive: true });
  await assert.rejects(backupNow(loc.root, { at }), { code: 'BACKUP_FAILED' });
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(`${file}.partial`), false);
}));

test('a copyTo failure keeps the primary backup and its audit row and leaves no partial (T8a)', () => inSandbox(async (sb) => {
  const loc = project(sb);
  const blocker = path.join(sb.mkdir('offsite'), 'a-file');
  fs.writeFileSync(blocker, 'not a folder');
  const copyTo = path.join(blocker, 'sub');
  fs.mkdirSync(sb.home, { recursive: true });
  fs.writeFileSync(path.join(sb.home, 'config.json'), JSON.stringify({ backup: { copyTo } }));
  let err: { code?: string; message?: string; details?: { primary?: string } } = {};
  await backupNow(loc.root).then(() => assert.fail('expected BACKUP_FAILED'), (e) => { err = e; });
  assert.equal(err.code, 'BACKUP_FAILED');
  const primary = err.details!.primary!;
  assert.ok(err.message!.includes(primary) && err.message!.includes(path.join(copyTo, loc.marker.id)), err.message);
  assert.equal(path.dirname(primary), path.join(loc.root, '.ekb', 'backups'));
  assert.equal(verifyBackup(primary).ok, true);
  const rows = auditDetails(loc.dbPath);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.file, primary);
  assert.equal(rows[0]!.copied_to, null);
  assert.ok(typeof rows[0]!.copy_error === 'string' && rows[0]!.copy_error.length > 0, JSON.stringify(rows[0]));
  assert.deepEqual(fs.readdirSync(path.dirname(blocker)), ['a-file']);
}));

test('a copyTo copy that fails part way leaves nothing named like a backup in the copy folder (T8a)', () => inSandbox(async (sb) => {
  const loc = project(sb);
  const copyTo = sb.mkdir('offsite');
  const at = new Date('2026-12-01T00:00:00.000Z');
  const name = backupName(loc.marker.id, at);
  // The sidecar's final name is taken by a folder, so the last rename fails after the database copy was renamed.
  fs.mkdirSync(path.join(copyTo, loc.marker.id, `${name}.sha256`, 'x'), { recursive: true });
  fs.mkdirSync(sb.home, { recursive: true });
  fs.writeFileSync(path.join(sb.home, 'config.json'), JSON.stringify({ backup: { copyTo } }));
  await assert.rejects(backupNow(loc.root, { at }), { code: 'BACKUP_FAILED' });
  assert.deepEqual(fs.readdirSync(path.join(copyTo, loc.marker.id)), [`${name}.sha256`]);
  assert.ok(fs.statSync(path.join(copyTo, loc.marker.id, `${name}.sha256`)).isDirectory());
}));

test('a failed pre-migration backup stops the migration and leaves no backup file (ruling 6)', () => inSandbox(async (sb) => {
  const loc = v1Project(sb);
  // The backup folder's path is taken by a regular file, so the backup cannot be written.
  const dir = path.join(loc.root, '.ekb', 'backups');
  fs.writeFileSync(dir, 'not a folder');
  assert.throws(() => openProjectDb(loc), { code: 'MIGRATION_BACKUP_FAILED' });
  assert.equal(count(loc.dbPath, 'SELECT max(version) FROM schema_migrations'), 1);
  assert.deepEqual(fs.readdirSync(path.join(loc.root, '.ekb')).filter((f) => f.includes('premigrate')), []);
  assert.equal(fs.readFileSync(dir, 'utf8'), 'not a folder');
}));
