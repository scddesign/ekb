import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { openProjectDb } from '../../src/db/open.ts';
import { findProject, initProject } from '../../src/project/discover.ts';
import { createEntry, getEntry } from '../../src/repo/entries.ts';
import { sandbox } from '../helpers.ts';

type Result = { code: number | null; stdout: string; stderr: string };

function run(args: string[]): Promise<Result> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(import.meta.dirname, 'worker.ts'), ...args],
      { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('8 processes x 50 increments lose nothing', { timeout: 120_000 }, async () => {
  const sb = sandbox();
  try {
    const root = sb.mkdir('proj');
    initProject(root, { name: 'conc', db: 'local' });
    const setup = openProjectDb(findProject(root)!);
    const entry = createEntry(setup, { category: 'risk', title: 'Counter', summary: 's', ext: { counter: 0 }, actor: 'setup' });
    setup.close();

    const startAt = String(Date.now() + 1500);
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) =>
      run([root, entry.id, '50', `w${i}`, startAt])));
    for (const r of results) assert.equal(r.code, 0, `worker failed: ${r.stderr}`);
    const stats = results.map((r) => JSON.parse(r.stdout.trim().split('\n').filter(Boolean).pop()!) as
      { ok: number; stale: number; busy: number });
    const sum = (k: 'ok' | 'stale' | 'busy'): number => stats.reduce((a, s) => a + s[k], 0);
    console.log(`# sums ok=${sum('ok')} stale=${sum('stale')} busy=${sum('busy')}`);

    const db = openProjectDb(findProject(root)!);
    try {
      const final = getEntry(db, entry.id)!;
      assert.equal(sum('ok'), 400);
      assert.equal(sum('busy'), 0);
      assert.equal((final.ext as { counter: number }).counter, 400);
      assert.equal(final.revision, 401);
      assert.equal((db.prepare('SELECT count(*) AS c FROM revisions WHERE entry_id = ?').get(entry.id) as { c: number }).c, 401);
      assert.equal((db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check, 'ok');
      assert.ok(sum('stale') > 0, 'processes contended');
    } finally { db.close(); }
  } finally { sb.cleanup(); }
});
