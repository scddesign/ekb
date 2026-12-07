import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { initProject } from '../../src/project/discover.ts';
import { withContext } from '../../src/services/context.ts';
import { git, runWithoutModule, sandbox } from '../helpers.ts';

const ROOT = path.resolve(import.meta.dirname, '../..');
const POST = [path.join(ROOT, 'src', 'cli', 'main.ts'), 'hook', 'post-tool-use'];
const FIXTURE = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'hooks', 'post-tool-use.ekb_context.json'), 'utf8'));

const post = (input: unknown) => {
  const r = spawnSync(process.execPath, POST, { input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const receipts = (dir: string) => withContext(dir, 'mcp', (ctx) =>
  ctx.project!.db.prepare('SELECT session_id, tool, returned FROM consultation_events ORDER BY id').all() as
    { session_id: string; tool: string; returned: string }[]);
const payload = (dir: string, response: unknown = FIXTURE.tool_response) =>
  ({ ...FIXTURE, cwd: dir, tool_input: { ...FIXTURE.tool_input, cwd: dir }, tool_response: response });
function project(fn: (dir: string, sb: ReturnType<typeof sandbox>) => void): void {
  const sb = sandbox();
  try {
    const dir = sb.mkdir('proj');
    sb.gitInit(dir);
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'init');
    initProject(dir, { name: 'rc', db: 'profile' });
    fn(dir, sb);
  } finally { sb.cleanup(); }
}

test('the recorded Claude Code payload writes one receipt (spec 14)', () => project((dir) => {
  const r = post(payload(dir));
  assert.deepEqual([r.code, r.out], [0, ''], r.err);
  const rows = receipts(dir);
  assert.deepEqual(rows.map((x) => [x.session_id, x.tool]), [[FIXTURE.session_id, 'ekb_context']]);
  // The recorded response had nothing to return; a response with a record names it.
  assert.deepEqual(JSON.parse(rows[0]!.returned), []);
  post(payload(dir, JSON.stringify({ results: [{ scope: 'project', ref: 'KI-1', revision: 3 }] })));
  assert.deepEqual(JSON.parse(receipts(dir)[1]!.returned), ['KI-1@3']);
}));

test('the receipt goes to the project the tool read, also from a worktree (spec 6; Review Focus 5)', () => project((dir, sb) => {
  const wt = path.join(path.dirname(dir), 'wt');
  git(dir, 'worktree', 'add', '-q', wt);
  const plain = sb.mkdir('plain');
  const r = post({ ...payload(wt), cwd: plain });
  assert.deepEqual([r.code, r.out], [0, ''], r.err);
  assert.equal(receipts(dir).length, 1);
}));

test('silent for other tools, outside a project and on unreadable input (R-13)', () => project((dir, sb) => {
  for (const input of [{ ...payload(dir), tool_name: 'Bash' }, payload(sb.mkdir('plain')), 'not json', {}]) {
    const r = post(input);
    assert.deepEqual([r.code, r.out], [0, ''], r.err);
  }
  assert.deepEqual(receipts(dir), []);
}));

test('a receipt that cannot be written is reported, exit 0 (spec 10.3)', () => project((dir) => {
  const db = withContext(dir, 'mcp', (ctx) => ctx.project!.loc.dbPath);
  fs.rmSync(db, { force: true });
  const r = post(payload(dir));
  assert.equal(r.code, 0, r.err);
  const j = JSON.parse(r.out);
  assert.equal(j.hookSpecificOutput.hookEventName, 'PostToolUse');
  assert.ok(j.hookSpecificOutput.additionalContext.startsWith('EKB unavailable'), r.out);
  assert.ok(j.hookSpecificOutput.additionalContext.length <= 1500);
}));

test('a receipt hook that cannot load exits 0 (R-13)', () => project((dir) => {
  const r = runWithoutModule(POST, '/post-tool-use.ts', payload(dir));
  assert.deepEqual([r.code, r.out], [0, ''], r.err);
}));

test('the error line is escaped and its message cut to 300 characters (ruling F6)', () => project((dir) => {
  const msg = `first line\nsecond\u001b[31m line ${'x'.repeat(600)}`;
  const hooks = `import { registerHooks } from 'node:module';
registerHooks({ load(url, ctx, next) {
  if (url.endsWith('/receipts.ts')) throw new Error(${JSON.stringify(msg)});
  return next(url, ctx);
} });`;
  const r = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(hooks)}`, ...POST],
    { input: JSON.stringify(payload(dir)), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const text: string = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  assert.ok(text.startsWith('EKB unavailable: the consultation receipt was not recorded ('), text);
  assert.doesNotMatch(text, /[\u0000-\u001f\u007f]/, 'no raw control characters');
  const inner = text.slice(text.indexOf('(') + 1, -1);
  assert.ok(inner.length > 0 && inner.length <= 300, String(inner.length));
  assert.ok(inner.startsWith('first line'), inner);
}));
