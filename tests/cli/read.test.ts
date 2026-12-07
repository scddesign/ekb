import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { openGlobalDb } from '../../src/db/open.ts';
import { initProject } from '../../src/project/discover.ts';
import { withContext } from '../../src/services/context.ts';
import { searchRecords } from '../../src/services/read.ts';
import { createRecord, updateRecord } from '../../src/services/records.ts';
import { sandbox } from '../helpers.ts';
import { cli, fakeIo } from './helpers.ts';

/** A project with two known issues, optionally with a global standard. */
async function withProject(fn: (dir: string, refs: { a: string; b: string; g: string | null }, home: string) => Promise<void>,
  opts: { global?: boolean } = {}): Promise<void> {
  const sb = sandbox();
  try {
    const dir = sb.mkdir('proj');
    sb.gitInit(dir);
    initProject(dir, { name: 'rd', db: 'profile' });
    if (opts.global) openGlobalDb().close();
    let g: string | null = null;
    const [a, b] = withContext(dir, 'cli', (ctx) => {
      const x = createRecord(ctx, { category: 'known_issue', title: 'Worker port stays open', summary: 'The worker keeps its port' });
      const y = createRecord(ctx, { category: 'known_issue', title: 'Billing exports are slow', summary: 'Nightly export crawls' });
      updateRecord(ctx, { ref: x.ref, expectedRevision: 1, patch: { summary: 'The worker keeps port 4000' }, reason: 'detail' });
      if (opts.global) {
        g = createRecord(ctx, { category: 'standard', title: 'Always close ports', summary: 'Release every socket on exit' }, 'global').ref;
      }
      return [x.ref, y.ref];
    });
    await fn(dir, { a: a!, b: b!, g }, sb.home);
  } finally { sb.cleanup(); }
}

test('search --json equals the service result; text prints ref and title per result', () => withProject(async (dir, r) => {
  const io = fakeIo({ cwd: dir });
  const expected = withContext(dir, 'cli', (ctx) => searchRecords(ctx, { query: 'worker' }));
  const j = await cli(io, 'search', 'worker', '--json');
  assert.equal(j.code, 0);
  assert.deepEqual(j.json(), expected);
  const t = await cli(io, 'search', '--category', 'known_issue');
  const lines = t.stdout.trimEnd().split('\n');
  assert.equal(lines.length, 2);
  assert.ok(lines.some((l) => l.includes(r.a) && l.includes('Worker port stays open')));
  assert.ok(lines.some((l) => l.includes(r.b) && l.includes('Billing exports are slow')));
}));

test('search takes FTS punctuation as text', () => withProject(async (dir) => {
  const io = fakeIo({ cwd: dir });
  assert.equal((await cli(io, 'search', '"foo')).code, 0);
  assert.equal((await cli(io, 'search', 'a AND (b')).code, 0);
}));

test('get --history --relations carries revisions, audit and links; history --revision 1; missing ref is NOT_FOUND', () => withProject(async (dir, r) => {
  const io = fakeIo({ cwd: dir });
  const g = (await cli(io, 'get', r.a, '--history', '--relations', '--json')).json();
  assert.equal(g.revisions.length, 2);
  assert.ok(Array.isArray(g.audit) && g.audit.length > 0);
  assert.deepEqual(g.links, []);
  assert.equal((await cli(io, 'get', r.a, '--compact', '--json')).json().body, undefined);
  const h = await cli(io, 'history', r.a, '--revision', '1', '--json');
  assert.equal(h.json().snapshot.title, 'Worker port stays open');
  assert.equal((await cli(io, 'history', r.a, '--json')).json().revisions.length, 2);
  const m = await cli(io, 'get', 'KI-999', '--json');
  assert.equal(m.code, 1);
  assert.equal(m.json().error.code, 'NOT_FOUND');
}));

test('audit filters by entry and since, newest first; over 500 is LIMIT', () => withProject(async (dir, r) => {
  const io = fakeIo({ cwd: dir });
  const all = (await cli(io, 'audit', '--json')).json().events;
  assert.ok(all.length >= 3);
  assert.deepEqual(all.map((e: { id: number }) => e.id), all.map((e: { id: number }) => e.id).sort((x: number, y: number) => y - x));
  const mine = (await cli(io, 'audit', '--entry', r.b, '--json')).json().events;
  assert.ok(mine.length >= 1 && mine.every((e: { ref: string }) => e.ref === r.b));
  assert.ok(mine.length < all.length);
  assert.equal((await cli(io, 'audit', '--since', '2999-01-01', '--json')).json().events.length, 0);
  assert.equal((await cli(io, 'audit', '--since', '2000-01-01', '--limit', '1', '--json')).json().events.length, 1);
  assert.equal((await cli(io, 'audit', '--since', 'not a date', '--json')).json().error.code, 'VALIDATION');
  const l = await cli(io, 'audit', '--limit', '501', '--json');
  assert.equal(l.code, 1);
  assert.equal(l.json().error.code, 'LIMIT');
}));

test('--global reads only the global database (spec 9.2)', () => withProject(async (dir, r) => {
  const io = fakeIo({ cwd: dir });
  assert.equal((await cli(io, 'get', r.a, '--global', '--json')).json().error.code, 'NOT_FOUND');
  const ok = await cli(io, 'get', r.g!, '--global', '--json');
  assert.equal(ok.code, 0);
  assert.equal(ok.json().scope, 'global');
  const s = (await cli(io, 'search', '--global', '--json')).json();
  assert.ok(s.results.length > 0 && s.results.every((x: { scope: string }) => x.scope === 'global'));
  const a = (await cli(io, 'audit', '--global', '--json')).json().events;
  assert.ok(a.length > 0 && a.every((e: { ref: string | null }) => e.ref === null || e.ref.startsWith('global:')));
}, { global: true }));

test('--global with the global database disabled is GLOBAL_DISABLED, exit 1', () => withProject(async (dir, _r, home) => {
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ global: { enabled: false } }));
  const r = await cli(fakeIo({ cwd: dir }), 'search', '--global', '--json');
  assert.equal(r.code, 1);
  assert.equal(r.json().error.code, 'GLOBAL_DISABLED');
}));

test('read commands outside a project exit 1 with PROJECT_NOT_INITIALIZED', async () => {
  const sb = sandbox();
  try {
    const io = fakeIo({ cwd: sb.mkdir('plain') });
    for (const argv of [['search'], ['get', 'KI-1'], ['history', 'KI-1'], ['audit']]) {
      const r = await cli(io, ...argv, '--json');
      assert.equal(r.code, 1, argv.join(' '));
      assert.equal(r.json().error.code, 'PROJECT_NOT_INITIALIZED', argv.join(' '));
    }
  } finally { sb.cleanup(); }
});
