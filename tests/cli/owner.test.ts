import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { openGlobalDb } from '../../src/db/open.ts';
import { initProject } from '../../src/project/discover.ts';
import { getEntry } from '../../src/repo/entries.ts';
import { type Ctx, withContext } from '../../src/services/context.ts';
import { createRecord, updateRecord } from '../../src/services/records.ts';
import { markReviewed, reviewLists } from '../../src/services/review.ts';
import { sandbox } from '../helpers.ts';
import { cli, fakeIo } from './helpers.ts';

const SRC = path.resolve(import.meta.dirname, '../../src');

async function withProject(fn: (dir: string) => Promise<void>): Promise<void> {
  const sb = sandbox();
  try {
    const dir = sb.mkdir('proj');
    sb.gitInit(dir);
    initProject(dir, { name: 'apc', db: 'profile' });
    openGlobalDb().close();
    await fn(dir);
  } finally { sb.cleanup(); }
}

const agent = <T>(dir: string, fn: (ctx: Ctx) => T): T => withContext(dir, 'mcp', fn);
const entry = (dir: string, ref: string) => withContext(dir, 'cli', (ctx) => getEntry(ctx.project!.db, ref)!);
const approvals = (dir: string) => withContext(dir, 'cli', (ctx) =>
  ctx.project!.db.prepare('SELECT * FROM approvals ORDER BY id').all().map((r) => ({ ...r })));

test('approve and reject are not commands (design: removed)', () => withProject(async (dir) => {
  const io = fakeIo({ cwd: dir });
  for (const cmd of ['approve', 'reject']) {
    const r = await cli(io, cmd, 'RISK-1');
    assert.equal(r.code, 1, cmd);
    assert.match(r.stderr, /unknown command/, cmd);
  }
}));

test('archive retires a record in one step', () => withProject(async (dir) => {
  const ref = agent(dir, (ctx) => createRecord(ctx, { category: 'lesson', title: 'Pin the toolchain', summary: 's' }).ref);
  const io = fakeIo({ cwd: dir });
  const r = await cli(io, 'archive', ref, '--reason', 'obsolete', '--json');
  assert.equal(r.code, 0, r.stdout);
  assert.ok(entry(dir, ref).archivedAt);
  assert.deepEqual(approvals(dir), []);
  assert.equal((await cli(io, 'archive', ref, '--json')).json().error.code, 'VALIDATION');
}));

test('archiving an accepted decision from the CLI succeeds and flags it', () => withProject(async (dir) => {
  const ref = agent(dir, (ctx) => {
    const { ref: r } = createRecord(ctx, { category: 'decision', title: 'Use SQLite per project', summary: 's' });
    updateRecord(ctx, { ref: r, expectedRevision: 1, patch: {}, transitionTo: 'accepted', reason: 'accept' });
    return r;
  });
  assert.equal(entry(dir, ref).reviewRequired, 0);
  const r = await cli(fakeIo({ cwd: dir }), 'archive', ref, '--reason', 'replaced', '--json');
  assert.equal(r.code, 0, r.stdout);
  assert.ok(entry(dir, ref).archivedAt);
  assert.equal(entry(dir, ref).reviewRequired, 1);
  assert.deepEqual(approvals(dir), []);
}));

test('the approval writers are gone (design)', () => {
  for (const f of ['services/approvals.ts', 'repo/approvals.ts', 'cli/commands/approve.ts']) {
    assert.equal(fs.existsSync(path.join(SRC, f)), false, f);
  }
  const files = fs.readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts'));
  for (const f of files) {
    const text = fs.readFileSync(path.join(SRC, f), 'utf8');
    for (const needle of ['INSERT INTO approvals', 'owner: true', 'OwnerGrant']) assert.ok(!text.includes(needle), `${f} has ${needle}`);
  }
});

const mk = (dir: string, title: string) => agent(dir, (ctx) => createRecord(ctx, { category: 'risk', title, summary: 's' }).ref);
const auditRows = (dir: string, action: string) => withContext(dir, 'cli', (ctx) =>
  ctx.project!.db.prepare('SELECT channel FROM audit_events WHERE action = ?').all(action).map((r) => ({ ...r })));

test('review <ref> marks owner-reviewed and prints the title and status (design)', () => withProject(async (dir) => {
  const ref = mk(dir, 'Disk fills up');
  const io = fakeIo({ cwd: dir });
  const r = await cli(io, 'review', ref);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.trim(), `owner-reviewed  ${ref}@1  ${entry(dir, ref).status}  Disk fills up`);
  const j = await cli(io, 'review', ref, '--json');
  assert.equal(j.json().unchanged[0].state, 'owner-reviewed');
  const ref2 = mk(dir, 'Second');
  assert.equal((await cli(io, 'review', ref2, '--json')).json().marked[0].state, 'owner-reviewed');
  assert.ok(auditRows(dir, 'review').every((a) => a.channel === 'cli'));
  assert.equal(auditRows(dir, 'review').length, 2);
}));

test('review with no arguments lists the two groups (design)', () => withProject(async (dir) => {
  const io = fakeIo({ cwd: dir });
  assert.equal((await cli(io, 'review')).stdout.trim(), 'nothing awaiting review');
  const a = mk(dir, 'One');
  const b = mk(dir, 'Two');
  agent(dir, (ctx) => markReviewed(ctx, { refs: [b] }));
  const r = await cli(io, 'review');
  assert.match(r.stdout, /^Unreviewed:$/m);
  assert.match(r.stdout, /^Agent-reviewed, awaiting the owner:$/m);
  assert.ok(r.stdout.includes(a) && r.stdout.includes(b));
  assert.deepEqual((await cli(io, 'review', '--json')).json(), withContext(dir, 'cli', (ctx) => reviewLists(ctx)));
}));

test('review --all-agent-reviewed promotes every agent-reviewed record (design)', () => withProject(async (dir) => {
  const [a, b, c] = [mk(dir, 'Alpha'), mk(dir, 'Bravo'), mk(dir, 'Charlie')];
  agent(dir, (ctx) => markReviewed(ctx, { refs: [a, b] }));
  const r = await cli(fakeIo({ cwd: dir }), 'review', '--all-agent-reviewed');
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.trim().split('\n').length, 2);
  assert.equal(entry(dir, a).reviewedBy, 'owner');
  assert.equal(entry(dir, b).reviewedBy, 'owner');
  assert.equal(entry(dir, c).reviewedBy, null);
}));

test('review takes several refs and a note', () => withProject(async (dir) => {
  const [a, b] = [mk(dir, 'Alpha'), mk(dir, 'Bravo')];
  const r = await cli(fakeIo({ cwd: dir }), 'review', a, b, '--note', 'looked');
  assert.equal(r.code, 0, r.stderr);
  assert.equal(entry(dir, a).reviewNote, 'looked');
  assert.equal(entry(dir, b).reviewNote, 'looked');
}));

test('the output names the revision marked, and a pinned ref refuses a newer one (Review Focus 1)', () => withProject(async (dir) => {
  const ref = mk(dir, 'Pinned');
  agent(dir, (ctx) => updateRecord(ctx, { ref, expectedRevision: 1, patch: { summary: 'changed' }, reason: 'edit' }));
  const r = await cli(fakeIo({ cwd: dir }), 'review', `${ref}@1`, '--json');
  assert.equal(r.code, 1);
  assert.equal(r.json().error.code, 'STALE_REVISION');
  assert.equal(entry(dir, ref).reviewedBy, null);
  const ok = await cli(fakeIo({ cwd: dir }), 'review', ref);
  assert.match(ok.stdout, new RegExp(`^owner-reviewed  ${ref}@2  `));
}));

test('review refuses refs with --all-agent-reviewed, and a note with nothing to mark', () => withProject(async (dir) => {
  const ref = mk(dir, 'Alpha');
  const io = fakeIo({ cwd: dir });
  for (const args of [[ref, '--all-agent-reviewed'], ['--note', 'x']]) {
    const r = await cli(io, 'review', ...args, '--json');
    assert.equal(r.code, 1);
    assert.equal(r.json().error.code, 'VALIDATION');
  }
}));

test('a title with control characters prints on one line', () => withProject(async (dir) => {
  const ref = mk(dir, 'bad\nline\u202Etitle');
  const io = fakeIo({ cwd: dir });
  assert.equal((await cli(io, 'review')).stdout.split('\n').filter((l) => l.includes(ref)).length, 1);
  const r = await cli(io, 'review', ref);
  assert.equal(r.stdout.trim().split('\n').length, 1);
  assert.ok(!r.stdout.includes('\u202E'));
}));
