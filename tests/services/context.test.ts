import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { openDb, openGlobalDb } from '../../src/db/open.ts';
import { backupDir, globalDbPath } from '../../src/db/paths.ts';
import { findProject, initProject } from '../../src/project/discover.ts';
import { createEntry, updateEntry } from '../../src/repo/entries.ts';
import { classifyError, EkbError, RETRYABLE } from '../../src/repo/errors.ts';
import { closeContext, dbFor, openContext, readMachineConfig, requireProject, withContext } from '../../src/services/context.ts';
import { approve } from '../fixture.ts';
import { sandbox } from '../helpers.ts';

const code = (c: string) => (err: unknown) => err instanceof EkbError && err.code === c;

function withProject(fn: (dir: string, home: string) => void): void {
  const sb = sandbox();
  try {
    const dir = sb.mkdir('proj');
    sb.gitInit(dir);
    initProject(dir, { name: 'ctx', db: 'profile' });
    fn(dir, sb.home);
  } finally { sb.cleanup(); }
}

test('openContext refuses a relative or missing cwd', () => {
  assert.throws(() => openContext('relative/dir', 'cli'), code('VALIDATION'));
  assert.throws(() => openContext(path.join(os.tmpdir(), 'ekb-no-such-dir-xyz'), 'cli'), code('VALIDATION'));
});

test('a folder with no marker has no project', () => {
  const sb = sandbox();
  try {
    const dir = sb.mkdir('plain');
    withContext(dir, 'mcp', (ctx) => {
      assert.equal(ctx.project, null);
      assert.equal(ctx.actor, 'agent');
      assert.throws(() => requireProject(ctx), code('PROJECT_NOT_INITIALIZED'));
      assert.throws(() => dbFor(ctx, 'project'), code('PROJECT_NOT_INITIALIZED'));
    });
  } finally { sb.cleanup(); }
});

test('a project with no global file has global null and enabled', () => withProject((dir) => {
  const ctx = openContext(dir, 'cli');
  try {
    assert.equal(ctx.actor, os.userInfo().username);
    assert.equal(ctx.global, null);
    assert.equal(ctx.globalEnabled, true);
    assert.equal(ctx.globalDegraded, false);
    assert.equal(dbFor(ctx, 'project'), requireProject(ctx).db);
    assert.throws(() => dbFor(ctx, 'global'), (e: unknown) => code('GLOBAL_DISABLED')(e) && (e as EkbError).hint === 'run ekb setup --global on');
    assert.equal(fs.existsSync(globalDbPath()), false);
  } finally { closeContext(ctx); }
}));

test('an existing global file opens, unless config disables it', () => withProject((dir, home) => {
  openGlobalDb().close();
  withContext(dir, 'cli', (ctx) => {
    assert.ok(ctx.global);
    assert.equal(dbFor(ctx, 'global'), ctx.global);
  });
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ global: { enabled: false } }));
  assert.deepEqual(readMachineConfig(), { global: { enabled: false }, backup: { copyTo: null }, strict: false });
  withContext(dir, 'cli', (ctx) => {
    assert.equal(ctx.global, null);
    assert.equal(ctx.globalEnabled, false);
    assert.throws(() => dbFor(ctx, 'global'), code('GLOBAL_DISABLED'));
  });
}));

// Owner 2026-12-06: as setup, a computer with no config has the global database off; a config without the key keeps it on.
test('readMachineConfig defaults when the file is missing: global off, and no global file is created', () => {
  const sb = sandbox({ config: false });
  try {
    assert.deepEqual(readMachineConfig(), { global: { enabled: false }, backup: { copyTo: null }, strict: false });
    const dir = sb.mkdir('plain');
    withContext(dir, 'cli', (ctx) => {
      assert.equal(ctx.globalEnabled, false);
      assert.equal(ctx.global, null);
      assert.throws(() => dbFor(ctx, 'global'), code('GLOBAL_DISABLED'));
    });
    assert.equal(fs.existsSync(globalDbPath()), false);
  } finally { sb.cleanup(); }
});

test('a broken global database degrades with a warning (P1)', () => withProject((dir, home) => {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(globalDbPath(), 'this is not a sqlite database, just some text padding it out '.repeat(100));
  withContext(dir, 'cli', (ctx) => {
    assert.ok(ctx.project);
    assert.equal(ctx.global, null);
    assert.equal(ctx.globalEnabled, true);
    assert.equal(ctx.globalDegraded, true);
    assert.equal(ctx.warnings.length, 1);
    assert.throws(() => dbFor(ctx, 'global'),
      (e: unknown) => code('GLOBAL_DISABLED')(e) && String((e as EkbError).hint).includes(ctx.warnings[0]!));
  });
}));

test('withContext closes the context even when fn throws', () => withProject((dir) => {
  let seen: ReturnType<typeof openContext> | undefined;
  assert.throws(() => withContext(dir, 'cli', (ctx) => { seen = ctx; throw new Error('boom'); }), /boom/);
  assert.equal(seen!.project!.db.isOpen, false);
}));

test('harden refuses direct approval writes (R-20 for the MCP process)', () => withProject((dir) => {
  withContext(dir, 'mcp', (ctx) => {
    const db = requireProject(ctx).db;
    const plain = openDb(ctx.project!.loc.dbPath);
    try {
      // A risk at pending_acceptance, with an approvals row written on a plain connection.
      let r = createEntry(db, { category: 'risk', title: 'A risk', summary: 's', actor: 'agent' }, 'mcp');
      r = updateEntry(db, r.id, 1, { status: 'under_assessment' }, 'agent', 'assess', 'mcp');
      r = updateEntry(db, r.id, 2, { status: 'pending_acceptance' }, 'agent', 'propose', 'mcp');

      const denied = /not authorized/;
      assert.throws(() => db.exec(`INSERT INTO approvals (entry_id, revision, base_sha, kind, to_status, decision, approver,
        rationale, approved_at) VALUES ('${r.id}', 3, '${r.contentSha}', 'transition', 'accepted', 'approve', 'x', 'y',
        '2026-12-04T10:00:00.000Z')`), denied);
      const a = approve(plain, { entryId: r.id, revision: 3, baseSha: r.contentSha, kind: 'transition', toStatus: 'accepted' });
      assert.throws(() => db.exec(`UPDATE approvals SET used_at = '2026-12-04T10:00:00.000Z' WHERE id = ${a}`), denied);
      for (const sql of [
        'DROP TRIGGER trg_entries_no_delete', 'DROP TABLE audit_events', 'DROP INDEX ix_entries_fp',
        'CREATE TABLE t (x)', 'CREATE TEMP TABLE t (x)', 'CREATE TRIGGER t AFTER INSERT ON entries BEGIN SELECT 1; END',
        'CREATE VIEW v AS SELECT 1', 'ALTER TABLE entries ADD COLUMN x', "ATTACH ':memory:' AS other",
        'DETACH other', 'PRAGMA writable_schema=1', 'PRAGMA foreign_keys=OFF', 'PRAGMA journal_mode=DELETE',
        'PRAGMA schema_version=1', 'PRAGMA recursive_triggers=OFF',
      ]) assert.throws(() => db.exec(sql), denied, sql);

      for (const sql of ['PRAGMA quick_check', 'PRAGMA integrity_check', 'PRAGMA schema_version', 'PRAGMA journal_mode']) {
        assert.doesNotThrow(() => db.prepare(sql).all(), sql);
      }
      const acc = updateEntry(db, r.id, 3, { status: 'accepted' }, 'agent', 'accept', 'mcp');
      assert.equal(acc.status, 'accepted');
      // FTS5 reads and writes work on a hardened connection (it queries PRAGMA data_version internally).
      assert.equal((db.prepare("SELECT count(*) AS n FROM entries_fts WHERE entries_fts MATCH 'risk'").get() as { n: number }).n, 1);
    } finally { plain.close(); }
  });
}));

test('every context is hardened (design: owner context removed)', () => withProject((dir) => {
  for (const channel of ['cli', 'mcp', 'hook'] as const) {
    withContext(dir, channel, (ctx) => {
      assert.throws(() => ctx.project!.db.exec(`INSERT INTO approvals (entry_id, revision, base_sha, kind, to_status, decision,
        approver, rationale, approved_at) VALUES ('x', 1, 'y', 'transition', 'accepted', 'approve', 'x', 'y',
        '2026-12-04T10:00:00.000Z')`), /not authorized/, channel);
    });
  }
}));

test('a missing project database is refused, never recreated (handoff)', () => withProject((dir) => {
  const loc = findProject(dir)!;
  fs.rmSync(loc.dbPath);
  assert.throws(() => openContext(dir, 'mcp'), (e: unknown) => code('DB_UNAVAILABLE')(e)
    && /ekb restore/.test((e as EkbError).hint ?? '') && (e as EkbError).hint!.includes(backupDir(loc))
    && (e as EkbError).message === `project database is missing: ${loc.dbPath}`);
  assert.equal(fs.existsSync(loc.dbPath), false);
}));

test('machine config is strict (handoff)', () => {
  const sb = sandbox();
  try {
    fs.mkdirSync(sb.home, { recursive: true });
    const file = path.join(sb.home, 'config.json');
    for (const bad of ['{"global": false}', '{"global": {"enabled": "no"}}', '{"globl": {}}', '{"global": {"enabled": true, "x": 1}}',
      '{"backup": {"copyTo": "relative/dir"}}', '{"backup": {"copyTo": 5}}', '{"strict": "yes"}', '{ not json', 'null']) {
      fs.writeFileSync(file, bad);
      assert.throws(() => readMachineConfig(), (e: unknown) => code('CONFIG_INVALID')(e) && (e as EkbError).hint === `Fix or delete ${file}.`, bad);
    }
    fs.writeFileSync(file, '{}');
    assert.deepEqual(readMachineConfig(), { global: { enabled: true }, backup: { copyTo: null }, strict: false });
    fs.writeFileSync(file, '{"strict": true}');
    assert.equal(readMachineConfig().strict, true);
    fs.writeFileSync(file, '{"global": {"enabled": false}}');
    assert.equal(readMachineConfig().global.enabled, false);
    fs.writeFileSync(file, JSON.stringify({ backup: { copyTo: path.resolve(sb.home, 'copies') } }));
    assert.equal(readMachineConfig().backup.copyTo, path.resolve(sb.home, 'copies'));
  } finally { sb.cleanup(); }
});

test('backupDir: project and global', () => withProject((dir, home) => {
  const loc = findProject(dir)!;
  assert.equal(backupDir(loc), path.join(loc.root, '.ekb', 'backups'));
  assert.equal(backupDir('global'), path.join(home, 'backups', 'global'));
}));

test('classifyError maps open faults by code (M4)', () => {
  const mk = (c: string) => new EkbError(c, 'm', 'h');
  for (const e of [mk('CONFIG_INVALID'), mk('INVALID_MARKER'), mk('MIGRATION_CHECKSUM'), mk('DB_ERROR'), new Error('boom')]) {
    const c = classifyError(e, true);
    assert.equal(c.code, 'DB_UNAVAILABLE');
    if (e instanceof EkbError) assert.equal(c.hint, 'h');
    assert.equal(c.message, e.message);
    assert.equal(classifyError(e, false).code, e instanceof EkbError ? e.code : 'DB_ERROR');
  }
  for (const c of ['VALIDATION', 'PROJECT_MISMATCH']) {
    assert.equal(classifyError(mk(c), true).code, c);
  }
  assert.deepEqual([...RETRYABLE].sort(), ['BUSY', 'DB_UNAVAILABLE']);
});
