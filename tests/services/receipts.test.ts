import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openGlobalDb } from '../../src/db/open.ts';
import { buildContext } from '../../src/retrieval/context.ts';
import { closeContext, type Ctx, openContext } from '../../src/services/context.ts';
import { listPreconditions } from '../../src/services/preconditions.ts';
import { checkReceipt, recordReceipt, responseData } from '../../src/services/receipts.ts';
import { createRecord } from '../../src/services/records.ts';
import { EkbError } from '../../src/repo/errors.ts';
import { git } from '../helpers.ts';
import { activePrecondition, fileCheck, GATE, withProject } from './precondition-helpers.ts';

type Row = Record<string, unknown>;
const rows = (ctx: Ctx): Row[] => ctx.project!.db.prepare('SELECT * FROM consultation_events ORDER BY id').all() as Row[];
const NOW = new Date('2026-12-05T10:00:00.000Z');
const base = { sessionId: 's1' };

test('responseData reads every shape a client may send (Review Focus 5)', () => {
  const obj = { a: 1, list: [1, 2] };
  const text = JSON.stringify(obj);
  const blocks = [{ type: 'text', text }];
  for (const shape of [{ content: blocks, structuredContent: obj }, { content: blocks }, blocks, text, obj]) {
    assert.deepEqual(responseData(shape), obj);
  }
  for (const bad of ['not json', 42, null]) assert.equal(responseData(bad), null);
});

test('a context receipt holds the session, the agent, the scope asked and what came back (spec 10.2)', () => withProject(async (ctx, root) => {
  const pre = activePrecondition(ctx, 'quokka worker up', { test_suite: 'unit', blocking: true, check: fileCheck('w.pid') });
  createRecord(ctx, { category: 'known_issue', title: 'Quokka habitat issue', summary: 's' });
  openGlobalDb().close();
  let toolResponse: unknown;
  const g = openContext(root, 'mcp'); // the global database did not exist when ctx opened
  try {
    createRecord(g, { category: 'standard', title: 'Quokka standard', summary: 's' }, 'global');
    toolResponse = { content: [{ type: 'text', text: JSON.stringify(buildContext(g, { task: 'quokka', files: ['src/a.ts'] })) }] };
  } finally { closeContext(g); }
  const toolInput = { task: 'quokka', stage: 'implement', files: ['src/a.ts'], cwd: root };
  const res = recordReceipt(ctx, { ...base, agentId: 'a1', agentType: 'Explore', tool: 'ekb_context', toolInput, toolResponse }, NOW);
  assert.ok(res);
  const [row] = rows(ctx);
  assert.deepEqual([row!.session_id, row!.agent_id, row!.agent_type, row!.tool, row!.stage, row!.role],
    ['s1', 'a1', 'Explore', 'ekb_context', 'implement', 'developer']);
  assert.deepEqual(JSON.parse(row!.query as string), { task: 'quokka', stage: 'implement', files: ['src/a.ts'] });
  const returned = JSON.parse(row!.returned as string) as string[];
  assert.ok(returned.includes(pre), String(returned));
  assert.ok(returned.includes('KI-1@1'), String(returned));
  assert.ok(returned.includes('global:STD-1@1'), String(returned));
  assert.deepEqual(JSON.parse(row!.blocking as string), [pre]);
  assert.equal(row!.overflow, 0);
  assert.equal(row!.git_head, git(root, 'rev-parse', 'HEAD').trim());
  assert.equal(row!.expires_at, '2026-12-05T14:00:00.000Z');
}));

test('an overflow response is recorded with refs, global prefix once, and no blocking (ruling F14)', () => withProject(async (ctx) => {
  const toolResponse = { mandatory: [{ ref: 'global:STD-2', title: 't' }, { ref: 'PRE-1', title: 't' }],
    results: [{ scope: 'global', ref: 'STD-3', revision: 2 }], overflow: true, mandatory_remaining: ['PRE-2'] };
  recordReceipt(ctx, { ...base, tool: 'ekb_context', toolInput: { task: 'x' }, toolResponse }, NOW);
  const [row] = rows(ctx);
  assert.deepEqual(JSON.parse(row!.returned as string), ['global:STD-2', 'PRE-1', 'global:STD-3@2']);
  assert.deepEqual(JSON.parse(row!.blocking as string), []);
  assert.equal(row!.overflow, 1);
  assert.equal(row!.role, 'orchestrator');
}));

test('a write tool and an error result leave no receipt (ruling 14)', () => withProject(async (ctx) => {
  assert.equal(recordReceipt(ctx, { ...base, tool: 'ekb_create', toolInput: {}, toolResponse: { ref: 'KI-1' } }, NOW), null);
  assert.equal(recordReceipt(ctx, { ...base, tool: 'ekb_get', toolInput: { ref: 'KI-9' }, toolResponse: { error: { code: 'NOT_FOUND' } } }, NOW), null);
  assert.deepEqual(rows(ctx), []);
}));

test('a query that looks like a secret is stored redacted (ruling 15)', () => withProject(async (ctx) => {
  recordReceipt(ctx, { ...base, tool: 'ekb_search', toolInput: { query: 'password=hunter2' }, toolResponse: { items: [] } }, NOW);
  assert.equal(rows(ctx)[0]!.query, '{"redacted":"password"}');
}));

test('a secret that straddles the 500-character cut is still found (ruling 15; final review I2)', () => withProject(async (ctx) => {
  const task = `${'x'.repeat(490)} AKIA${'ABCDEFGHIJKLMNOP'}`;
  recordReceipt(ctx, { ...base, tool: 'ekb_context', toolInput: { task }, toolResponse: { results: [] } }, NOW);
  assert.equal(rows(ctx)[0]!.query, '{"redacted":"aws_key"}');
}));

test('long query text is cut (spec 12: size caps)',() => withProject(async (ctx) => {
  const files = Array.from({ length: 200 }, (_, i) => `f${i}.ts`);
  recordReceipt(ctx, { ...base, tool: 'ekb_context', toolInput: { task: 'x'.repeat(2000), files }, toolResponse: { results: [] } }, NOW);
  const q = JSON.parse(rows(ctx)[0]!.query as string);
  assert.equal(q.task.length, 500);
  assert.equal(q.files.length, 50);
}));

test('a stage receipt is good for 4 hours and until HEAD moves (spec 4)', () => withProject(async (ctx, root) => {
  recordReceipt(ctx, { ...base, tool: 'ekb_context', toolInput: { task: 'x', stage: 'implement' }, toolResponse: { results: [] } }, NOW);
  const at = (h: number, q: { sessionId?: string; stage: string } = { stage: 'implement' }) =>
    checkReceipt(ctx, { sessionId: 's1', ...q }, new Date(NOW.getTime() + h * 3_600_000));
  assert.equal(at(0).ok, true);
  assert.equal(at(0).receipt!.tool, 'ekb_context');
  assert.equal(at(4).reason, 'expired');
  assert.equal(at(0, { sessionId: 's2', stage: 'implement' }).reason, 'none');
  assert.equal(at(0, { stage: 'test-run' }).reason, 'none');
  git(root, 'commit', '-q', '--allow-empty', '-m', 'more');
  assert.equal(at(0).reason, 'git head changed');
  assert.throws(() => checkReceipt(ctx, { sessionId: 's1' }), (e) => e instanceof EkbError && e.code === 'VALIDATION');
  assert.throws(() => checkReceipt(ctx, { sessionId: 's1', suite: 'a', stage: 'b' }), (e) => e instanceof EkbError && e.code === 'VALIDATION');
}));

test('a suite receipt comes from ekb_preconditions, by suite or by command (ruling 17)', () => withProject(async (ctx) => {
  activePrecondition(ctx, 'unit db up', { test_suite: 'unit', blocking: true, check: fileCheck('a.txt') });
  const toolResponse = await listPreconditions(ctx, { command: GATE.unit });
  recordReceipt(ctx, { ...base, tool: 'ekb_preconditions', toolInput: { command: GATE.unit }, toolResponse }, NOW);
  assert.equal(checkReceipt(ctx, { sessionId: 's1', suite: 'unit' }, NOW).ok, true);
  assert.equal(checkReceipt(ctx, { sessionId: 's1', suite: 'e2e' }, NOW).reason, 'none');
  assert.equal(JSON.parse(rows(ctx)[0]!.blocking as string).length, 1);
}));
