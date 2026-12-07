import assert from 'node:assert/strict';
import { test } from 'node:test';
import { initProject } from '../../src/project/discover.ts';
import { buildContext } from '../../src/retrieval/context.ts';
import { withContext } from '../../src/services/context.ts';
import { createRecord, updateRecord } from '../../src/services/records.ts';
import { sandbox } from '../helpers.ts';
import { cli, fakeIo } from './helpers.ts';

async function withProject(fn: (dir: string) => Promise<void>): Promise<void> {
  const sb = sandbox();
  try {
    const dir = sb.mkdir('proj');
    sb.gitInit(dir);
    initProject(dir, { name: 'rv', db: 'profile' });
    await fn(dir);
  } finally { sb.cleanup(); }
}

const rows = (dir: string, sql: string) => withContext(dir, 'cli', (ctx) => ctx.project!.db.prepare(sql).all().map((r) => ({ ...r })));

test('component add writes the components table and audits on the cli channel (handoff)', () => withProject(async (dir) => {
  const io = fakeIo({ cwd: dir });
  const r = await cli(io, 'component', 'add', 'api', '--name', 'API', '--glob', 'server/**', '--glob', 'lib/**', '--json');
  assert.equal(r.code, 0);
  assert.deepEqual(r.json(), { key: 'api', name: 'API', path_globs: ['server/**', 'lib/**'], created: true });
  assert.equal(rows(dir, 'SELECT * FROM components').length, 1);
  assert.deepEqual(rows(dir, "SELECT channel FROM audit_events WHERE action = 'component'"), [{ channel: 'cli' }]);
  const again = await cli(io, 'component', 'add', 'api', '--glob', 'x/**', '--json');
  assert.equal(again.json().created, false);
  assert.equal(rows(dir, 'SELECT * FROM components').length, 1);
}));

test("a component's globs make retrieval component-aware (spec 7.2)", () => withProject(async (dir) => {
  const ref = withContext(dir, 'cli', (ctx) => createRecord(ctx, { category: 'known_issue', title: 'Api thing', summary: 'quokka',
    components: ['api'] }).ref);
  const ask = () => withContext(dir, 'cli', (ctx) => JSON.stringify(buildContext(ctx, { task: 'unrelated words', files: ['server/a.js'] })));
  assert.ok(!ask().includes(ref));
  assert.equal((await cli(fakeIo({ cwd: dir }), 'component', 'add', 'api', '--glob', 'server/**')).code, 0);
  assert.ok(ask().includes(ref));
}));

test('component add validates', () => withProject(async (dir) => {
  const io = fakeIo({ cwd: dir });
  const globs = (n: number) => Array(n).fill(['--glob', 'a']).flat();
  for (const argv of [['Bad Key'], ['k', '--glob', '../x'], ['k', '--glob', '/abs'], ['k', ...globs(51)]]) {
    const r = await cli(io, 'component', 'add', ...argv, '--json');
    assert.equal(r.code, 1, argv.join(' '));
    assert.equal(r.json().error.code, 'VALIDATION');
  }
  assert.equal((await cli(io, 'component', 'add', '--json')).json().error.code, 'VALIDATION');
}));

test('review-due prints the check and exits 0; --json is the service result', () => withProject(async (dir) => {
  const ref = withContext(dir, 'cli', (ctx) => {
    const r = createRecord(ctx, { category: 'risk', title: 'Shared dev database', summary: 's', severity: 'high', ext: { likelihood: 2 } });
    updateRecord(ctx, { ref: r.ref, expectedRevision: 1, patch: { reviewDue: '2020-01-01' }, reason: 'r' });
    return r.ref;
  });
  const io = fakeIo({ cwd: dir });
  const j = await cli(io, 'review-due', '--json');
  assert.equal(j.code, 0);
  assert.deepEqual(j.json().items.map((i: { ref: string; reason: string }) => [i.ref, i.reason]), [[ref, 'due']]);
  assert.ok((await cli(io, 'review-due')).stdout.includes(ref));
}));

test('review-due text says nothing due when nothing is', () => withProject(async (dir) => {
  const r = await cli(fakeIo({ cwd: dir }), 'review-due');
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), 'nothing due');
}));
