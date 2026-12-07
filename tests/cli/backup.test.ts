import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { initProject } from '../../src/project/discover.ts';
import { sandbox } from '../helpers.ts';
import { cli, fakeIo } from './helpers.ts';

async function inSandbox(fn: (sb: ReturnType<typeof sandbox>) => Promise<void>): Promise<void> {
  const sb = sandbox();
  try { await fn(sb); } finally { sb.cleanup(); }
}

test('backup --json prints the BackupResult; backup verify checks it (spec 9.2, 13)', () => inSandbox(async (sb) => {
  const dir = sb.mkdir('proj');
  sb.gitInit(dir);
  const loc = initProject(dir, { name: 'c' });
  const io = fakeIo({ cwd: dir });
  const r = await cli(io, 'backup', '--json');
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const b = r.json();
  assert.deepEqual(Object.keys(b).sort(), ['bytes', 'copied_to', 'file', 'pruned', 'sha256']);
  assert.equal(path.dirname(b.file), path.join(loc.root, '.ekb', 'backups'));

  const ok = await cli(io, 'backup', 'verify', b.file, '--json');
  assert.equal(ok.code, 0, ok.stdout);
  assert.equal(ok.json().ok, true);

  const buf = fs.readFileSync(b.file);
  buf[buf.length - 100] = buf[buf.length - 100]! ^ 0xff;
  fs.writeFileSync(b.file, buf);
  const bad = await cli(io, 'backup', 'verify', path.relative(dir, b.file), '--json');
  assert.equal(bad.code, 1);
  assert.equal(bad.json().error.code, 'BACKUP_INVALID');
  assert.match(bad.json().error.message, /sha256 mismatch/);

  const to = await cli(io, 'backup', '--to', "Zo\u00eb O'Brien", '--json');
  assert.equal(to.code, 0, to.stdout);
  assert.equal(path.dirname(to.json().file), path.join(dir, "Zo\u00eb O'Brien"));
}));

test('backup with the database missing exits 3 (spec 9.2)', () => inSandbox(async (sb) => {
  const dir = sb.mkdir('proj');
  sb.gitInit(dir);
  const loc = initProject(dir, { name: 'c' });
  fs.rmSync(loc.dbPath);
  const r = await cli(fakeIo({ cwd: dir }), 'backup');
  assert.equal(r.code, 3);
  assert.match(r.stderr, /DB_UNAVAILABLE/);
}));

test('backup with an unreadable marker or machine config exits 3 like every other command (T8c)', () => inSandbox(async (sb) => {
  const dir = sb.mkdir('proj');
  sb.gitInit(dir);
  const loc = initProject(dir, { name: 'c' });
  fs.mkdirSync(sb.home, { recursive: true });
  fs.writeFileSync(path.join(sb.home, 'config.json'), '{ not json');
  const cfg = await cli(fakeIo({ cwd: dir }), 'backup', '--json');
  assert.equal(cfg.code, 3, cfg.stdout);
  assert.equal(cfg.json().error.code, 'DB_UNAVAILABLE');
  assert.match(cfg.json().error.message, /machine config/);
  fs.rmSync(path.join(sb.home, 'config.json'));
  fs.writeFileSync(path.join(loc.root, '.ekb', 'project.json'), '{ not json');
  const marker = await cli(fakeIo({ cwd: dir }), 'backup', '--json');
  assert.equal(marker.code, 3, marker.stdout);
  assert.match(marker.json().error.message, /Invalid project marker/);
}));
