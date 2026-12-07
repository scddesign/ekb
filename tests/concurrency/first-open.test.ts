import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { openProjectDb } from '../../src/db/open.ts';
import { findProject, initProject } from '../../src/project/discover.ts';
import { sandbox } from '../helpers.ts';

type Result = { code: number | null; stderr: string };

test('8 processes opening a brand-new project database all succeed', { timeout: 120_000 }, async () => {
  const sb = sandbox();
  const children: ChildProcess[] = [];
  try {
    const root = sb.mkdir('proj');
    const loc = initProject(root, { name: 'first', db: 'local' });
    fs.rmSync(loc.dbPath);
    assert.equal(fs.existsSync(loc.dbPath), false, 'database file does not exist yet');

    const startAt = String(Date.now() + 1500);
    const results = await Promise.all(Array.from({ length: 8 }, () => new Promise<Result>((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(import.meta.dirname, 'opener.ts'), root, startAt, '5'],
        { env: process.env, stdio: ['ignore', 'ignore', 'pipe'] });
      children.push(child);
      let stderr = '';
      child.stderr!.on('data', (d: Buffer) => { stderr += d.toString(); });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stderr }));
    })));
    const failed = results.filter((r) => r.code !== 0);
    assert.equal(failed.length, 0, `${failed.length}/8 openers failed:\n${failed.map((r) => r.stderr).join('\n')}`);

    const db = openProjectDb(findProject(root)!);
    try {
      const meta = db.prepare('SELECT scope, project_id, name FROM meta').all();
      assert.deepEqual(meta.map((m) => ({ ...m })), [{ scope: 'project', project_id: loc.marker.id, name: 'first' }]);
      assert.deepEqual(db.prepare('SELECT version FROM schema_migrations').all().map((r) => r.version), [1, 2, 3]);
      assert.equal((db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check, 'ok');
    } finally { db.close(); }
  } finally {
    for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill();
    sb.cleanup();
  }
});
