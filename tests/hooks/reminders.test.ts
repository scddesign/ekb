import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { openGlobalDb } from '../../src/db/open.ts';
import { unrecordedOwnerAsk } from '../../src/hooks/owner-ask.ts';
import { isShipCommand } from '../../src/hooks/ship.ts';
import { initProject } from '../../src/project/discover.ts';
import { listAudit } from '../../src/repo/audit.ts';
import { getEntry } from '../../src/repo/entries.ts';
import { type Ctx, withContext } from '../../src/services/context.ts';
import { createRecord, recordVerification, updateRecord } from '../../src/services/records.ts';
import { markReviewed } from '../../src/services/review.ts';
import { git, runWithoutModule, sandbox, STRICT_CASES, strictCase } from '../helpers.ts';

const ROOT = path.resolve(import.meta.dirname, '../..');
const MAIN = path.join(ROOT, 'src', 'cli', 'main.ts');
const SESSION = [MAIN, 'hook', 'session-start'];
const PRE = [MAIN, 'hook', 'pre-tool-use'];

const on = (b: string | null) => ({ branch: () => b });

test('isShipCommand matches the design\'s ship commands (Review Focus 5)', () => {
  const main = on('main');
  const yes: [string, { branch: () => string | null }][] = [
    ['git push origin main', on(null)], ['git push origin master', on(null)], ['git push origin HEAD:main', on(null)],
    ['git push -u origin feature:main', on(null)], ['git -C repo push origin master', on(null)], ['git push --all', on(null)],
    ['git push', main], ['git push origin', main], ['git push origin HEAD', main], ['gh pr merge 12 --squash', on(null)],
    ['npm publish', on(null)], ['cd x && npm publish', on(null)], ['"git" push origin main', on(null)],
    ['git --git-dir x push origin main', on(null)], ['git --work-tree x push origin main', on(null)],
    ['& "C:\\Program Files\\Git\\cmd\\git.exe" push origin main', on(null)], ['"C:/Program Files/nodejs/npm.cmd" publish', on(null)],
    ['git push origin +main', on(null)], ['git push origin refs/heads/master', on(null)], ['git push --mirror', on(null)],
    ['gh.exe pr merge 3', on(null)], ['npm.cmd publish', on(null)], ['git -c a=b push origin main', on(null)],
  ];
  for (const [c, o] of yes) assert.equal(isShipCommand(c, { ...o, ps: c.includes('\\') }), true, c);
  const no: [string, { branch: () => string | null }][] = [
    ['git push origin feature', main], ['git push', on('feature')], ['git push origin main-backup', on(null)],
    ['git status', main], ['gh pr view 12', on(null)], ['npm run publish-docs', on(null)],
    ['git commit -m "git push origin main"', main], ['git push', on(null)],
  ];
  for (const [c, o] of no) assert.equal(isShipCommand(c, o), false, c);
  assert.equal(isShipCommand('npm run deploy:prod', { ...on(null), extra: ['^npm run deploy'] }), true);
  assert.equal(isShipCommand('npm run deploy:prod', { ...on(null), extra: ['('] }), false);
  assert.equal(isShipCommand('npm run deploy:prod', { ...on(null), extra: 'deploy' }), false);
  assert.equal(isShipCommand('npm run deploy:prod', { ...on(null), extra: ['(', '^npm run deploy'] }), true);
});

function project(fn: (dir: string, ctx: Ctx) => void, opts: { git?: boolean; strict?: boolean } = {}): void {
  const sb = sandbox({ strict: opts.strict ?? true });
  try {
    const dir = sb.mkdir('proj');
    if (opts.git !== false) sb.gitInit(dir);
    initProject(dir, { name: 'rem', db: 'profile' });
    withContext(dir, 'mcp', (ctx) => fn(dir, ctx));
  } finally { sb.cleanup(); }
}

// Final review M3: titles share no token, so the duplicate check (spec 7.4: digits and hex dropped) never trips.
// Each title's words carry a letter code of n with no digit and no hex letter.
let n = 0;
const code = (i: number): string => Array.from({ length: 3 }, (_, k) => 'ghijklmnopqrstuvwxyz'[Math.floor(i / 20 ** k) % 20]).join('');
const fresh = (): string => { const c = code(n++); return `${c}ka ${c}lo ${c}mu ${c}nu`; };
const risk = (ctx: Ctx): string => createRecord(ctx, { category: 'risk', title: fresh(), summary: 's' }).ref;

const SCOPE = { components: ['api'], paths: ['server/**'], versions: '2.x', reach: { tenant: 'acme', min_level: 3 },
  severity_ceiling: 'high' as const, evidence_fingerprints: ['f1'] };
function lapsedRisk(ctx: Ctx, title = fresh()): string {
  const r = createRecord(ctx, { category: 'risk', title, summary: 's', severity: 'high',
    components: ['api'], ext: { likelihood: 2, scope: SCOPE } });
  let rev = 1;
  for (const s of ['under_assessment', 'pending_acceptance']) {
    rev = updateRecord(ctx, { ref: r.ref, expectedRevision: rev, patch: {}, transitionTo: s, reason: s }).revision;
  }
  updateRecord(ctx, { ref: r.ref, expectedRevision: rev, patch: { reviewDue: new Date(Date.now() - 86_400_000).toISOString() },
    transitionTo: 'accepted', reason: 'accepted' });
  return r.ref;
}

function run(script: string[], input: object): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, script, { input: JSON.stringify(input), encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const pre = (cwd: string, command: string, tool = 'Bash') => run(PRE, { cwd, tool_name: tool, tool_input: { command } });
const session = (cwd: string, source = 'startup') => run(SESSION, { cwd, hook_event_name: 'SessionStart', source });

test('SessionStart lists the two groups and the due items (design)', () => project((dir, ctx) => {
  const unrev = risk(ctx);
  const agent = risk(ctx);
  markReviewed(ctx, { refs: [agent] });
  const lapsed = lapsedRisk(ctx);
  markReviewed({ ...ctx, channel: 'cli' }, { refs: [lapsed] });
  for (const source of ['startup', 'clear', 'resume', 'fork']) {
    const r = session(dir, source);
    assert.equal(r.code, 0, r.err);
    const j = JSON.parse(r.out);
    assert.ok(j.hookSpecificOutput.additionalContext.endsWith(j.systemMessage), source);
    assert.equal(j.hookSpecificOutput.hookEventName, 'SessionStart');
    for (const ref of [unrev, agent, lapsed]) assert.ok(j.systemMessage.includes(ref), `${ref} in ${source}: ${j.systemMessage}`);
  }
  const e = getEntry(ctx.project!.db, lapsed)!;
  assert.equal(e.status, 'expired');
  assert.equal(listAudit(ctx.project!.db, e.id).find((a) => a.action === 'reassess')?.channel, 'hook');
}));

const blockingPc = (ctx: Ctx, t = fresh()): string => {
  const r = createRecord(ctx, { category: 'test_precondition', title: t, summary: 's', ext: { blocking: true } });
  recordVerification(ctx, { ref: r.ref, expectedRevision: 1, method: 'manual', result: 'pass',
    evidence: { kind: 'test', ref: 'run-1', summary: 'ok' } });
  let rev = 2;
  for (const st of ['verified', 'active']) rev = updateRecord(ctx, { ref: r.ref, expectedRevision: rev, patch: {}, transitionTo: st, reason: st }).revision;
  return r.ref;
};

test('SessionStart gives the status line to the agent only (ruling 18)', () => project((dir, ctx) => {
  const pc = blockingPc(ctx);
  const r = session(dir);
  assert.equal(r.code, 0, r.err);
  const j = JSON.parse(r.out);
  assert.equal(j.systemMessage, undefined);
  assert.equal(j.hookSpecificOutput.additionalContext,
    `EKB project ${ctx.project!.loc.marker.id}. Open critical or high issues: 0. Risks due for review: 0. Blocking preconditions: 1 (${pc}).`);
}));

test('simple mode: SessionStart gives the status line and no review text (simple mode)', () => project((dir, ctx) => {
  risk(ctx);
  const pc = blockingPc(ctx);
  const r = session(dir);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out), { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext:
    `EKB project ${ctx.project!.loc.marker.id}. Open critical or high issues: 0. Risks due for review: 0. Blocking preconditions: 1 (${pc}).` } });
}, { strict: false }));

test('SessionStart gives review text only when the user settings hold EKB deny rules, and fails closed (ruling S1)', () => {
  for (const c of STRICT_CASES) {
    const sb = strictCase(c);
    try {
      const dir = sb.mkdir('proj');
      sb.gitInit(dir);
      initProject(dir, { name: 'rem', db: 'profile' });
      const ref = withContext(dir, 'mcp', (ctx) => { blockingPc(ctx); return risk(ctx); });
      const r = session(dir);
      assert.equal(r.code, 0, r.err);
      const j = JSON.parse(r.out);
      const agent: string = j.hookSpecificOutput.additionalContext;
      assert.ok(agent.startsWith('EKB project'), `${c.name}: ${r.out}`);
      if (c.strict) assert.ok(j.systemMessage.includes(ref) && agent.includes(ref), `${c.name}: ${r.out}`);
      else assert.deepEqual([j.systemMessage, agent.includes(ref)], [undefined, false], `${c.name}: ${r.out}`);
    } finally { sb.cleanup(); }
  }
});

test('SessionStart after compaction tells the agent and not the owner (ruling 18)', () => project((dir, ctx) => {
  const ref = risk(ctx);
  const r = session(dir, 'compact');
  assert.equal(r.code, 0, r.err);
  const j = JSON.parse(r.out);
  assert.equal(j.systemMessage, undefined);
  assert.ok(j.hookSpecificOutput.additionalContext.includes(ref));
}));

test('SessionStart stays within 1,500 characters with the status line (spec 10.2)', () => project((dir, ctx) => {
  for (let i = 0; i < 30; i++) risk(ctx);
  for (let i = 0; i < 11; i++) blockingPc(ctx);
  const j = JSON.parse(session(dir).out);
  assert.ok(j.systemMessage.length <= 1500 && j.hookSpecificOutput.additionalContext.length <= 1500);
  assert.ok(j.hookSpecificOutput.additionalContext.startsWith('EKB project'));
}));

const SUBAGENT = [MAIN, 'hook', 'subagent-start'];
const recorded = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'hooks', 'subagent-start.json'), 'utf8'));

test('SubagentStart injects the briefing (spec 10.2)', () => project((dir, ctx) => {
  const pc = blockingPc(ctx);
  const r = run(SUBAGENT, { ...recorded, cwd: dir });
  assert.equal(r.code, 0, r.err);
  const j = JSON.parse(r.out);
  assert.equal(j.hookSpecificOutput.hookEventName, 'SubagentStart');
  assert.ok(j.hookSpecificOutput.additionalContext.includes('your role here: developer'));
  assert.ok(j.hookSpecificOutput.additionalContext.includes(pc));
  assert.equal(j.systemMessage, undefined);
}));

test('SubagentStart stays within 1,500 characters with a long project id (spec 10.2; final review M4)', () => {
  const sb = sandbox();
  try {
    const dir = sb.mkdir('proj');
    sb.gitInit(dir);
    // ID_RE has no length bound; the briefing's first line, which always stays, holds the id.
    initProject(dir, { name: 'rem', db: 'local', id: `${'a'.repeat(1_600)}-bcdefg` });
    const r = run(SUBAGENT, { ...recorded, cwd: dir });
    assert.equal(r.code, 0, r.err);
    const text: string = JSON.parse(r.out).hookSpecificOutput.additionalContext;
    assert.ok(text.startsWith('EKB records'), text.slice(0, 100));
    assert.equal(text.length, 1_500);
  } finally { sb.cleanup(); }
});

test('SubagentStart is silent outside a project and exits 0 when it cannot load (R-13)',() => project((dir, ctx) => {
  const sb = sandbox();
  try {
    const plain = run(SUBAGENT, { ...recorded, cwd: sb.mkdir('plain') });
    assert.deepEqual([plain.code, plain.out], [0, '']);
  } finally { sb.cleanup(); }
  const failed = runWithoutModule(SUBAGENT, '/services/briefing.ts', { ...recorded, cwd: dir });
  assert.equal(failed.code, 0, failed.err);
  assert.match(JSON.parse(failed.out).hookSpecificOutput.additionalContext, /^EKB unavailable/);
  ctx.project!.db.close();
  fs.rmSync(ctx.project!.loc.dbPath);
  const r = run(SUBAGENT, { ...recorded, cwd: dir });
  assert.equal(r.code, 0);
  const text: string = JSON.parse(r.out).hookSpecificOutput.additionalContext;
  assert.match(text, /^EKB unavailable/);
  assert.ok(text.length <= 1500);
}));

/** A hook in which one module fails to load with a hostile message: a newline, an ESC sequence and over 600 characters. */
function runWithHostileFailure(script: string[], module: string, input: object): { code: number | null; out: string } {
  const msg = `line one\n\u001b[31mred\u001b[0m ${'x'.repeat(700)}`;
  const hooks = `import { registerHooks } from 'node:module';
registerHooks({ load(url, ctx, next) {
  if (url.endsWith('${module}')) throw new Error(${JSON.stringify(msg)});
  return next(url, ctx);
} });`;
  const r = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(hooks)}`, ...script],
    { input: JSON.stringify(input), encoding: 'utf8' });
  return { code: r.status, out: r.stdout };
}
const PREFIX = 'EKB unavailable: ';
function assertCleanLine(line: string): void {
  assert.ok(line.startsWith(PREFIX), line);
  assert.ok(!/[\x00-\x1f\x7f]/.test(line), 'raw control character');
  assert.ok(line.length > PREFIX.length && line.length - PREFIX.length <= 300, String(line.length));
}

test('a failing hook error line is escaped and cut to 300 characters (rulings F6, F15)', () => project((dir) => {
  const sub = runWithHostileFailure(SUBAGENT, '/services/briefing.ts', { ...recorded, cwd: dir });
  assert.equal(sub.code, 0);
  assertCleanLine(JSON.parse(sub.out).hookSpecificOutput.additionalContext);
  for (const source of ['startup', 'compact']) {
    const r = runWithHostileFailure(SESSION, '/services/briefing.ts', { cwd: dir, source });
    assert.equal(r.code, 0, source);
    const j = JSON.parse(r.out);
    assertCleanLine(j.systemMessage);
    assert.equal(j.hookSpecificOutput.additionalContext, j.systemMessage, source);
  }
}));

test('SessionStart is silent when the owner has reviewed everything (design)', () => project((dir, ctx) => {
  const r = risk(ctx);
  markReviewed({ ...ctx, channel: 'cli' }, { refs: [r] });
  const out = session(dir);
  assert.equal(out.code, 0);
  assert.equal(out.out, '');
}));

test('SessionStart is silent outside a project (Review Focus 3)', () => {
  const sb = sandbox();
  try {
    const dir = sb.mkdir('plain');
    const r = session(dir);
    assert.deepEqual([r.code, r.out], [0, '']);
    assert.deepEqual(run(SESSION, {}).out, '');
  } finally { sb.cleanup(); }
});

test('SessionStart reports an unavailable knowledge base and still exits 0 (Review Focus 3)', () => project((dir, ctx) => {
  const marker = path.join(dir, '.ekb', 'project.json');
  const db = ctx.project!.loc.dbPath;
  ctx.project!.db.close();
  fs.rmSync(db);
  let r = session(dir);
  assert.equal(r.code, 0);
  assert.match(JSON.parse(r.out).systemMessage, /^EKB unavailable/);
  fs.writeFileSync(marker, '{ not json');
  r = session(dir);
  assert.equal(r.code, 0);
  assert.match(JSON.parse(r.out).systemMessage, /^EKB unavailable/);
}));

test('the first session of the day backs the project up, as the hook (spec 13)', () => project((dir, ctx) => {
  risk(ctx);
  const bdir = path.join(dir, '.ekb', 'backups');
  assert.equal(session(dir).code, 0);
  const dbs = fs.readdirSync(bdir).filter((f) => f.endsWith('.db'));
  assert.equal(dbs.length, 1);
  assert.ok(fs.existsSync(path.join(bdir, `${dbs[0]}.sha256`)));
  const row = ctx.project!.db.prepare("SELECT channel FROM audit_events WHERE action = 'backup'").all();
  assert.deepEqual(row.map((r) => r.channel), ['hook']);
  session(dir);
  assert.equal(fs.readdirSync(bdir).filter((f) => f.endsWith('.db')).length, 1);
}));

test('a backup that fails does not break the session (R-13)', () => project((dir, ctx) => {
  const ref = risk(ctx);
  fs.writeFileSync(path.join(dir, '.ekb', 'backups'), 'not a folder');
  const r = session(dir);
  assert.equal(r.code, 0, r.err);
  const m: string = JSON.parse(r.out).systemMessage;
  assert.ok(m.includes(ref));
  assert.ok(m.split('\n').some((l) => l.startsWith('EKB backup failed')), m);
  assert.ok(m.length <= 1500);
}));

test('a failing backup is not cut off by a full reminder (final review M1)', () => {
  const sb = sandbox();
  try {
    // A long folder name makes the failure lines long; full groups make the reminder long.
    const dir = sb.mkdir(`proj-${'x'.repeat(185)}`);
    sb.gitInit(dir);
    initProject(dir, { name: 'rem', db: 'local' });
    withContext(dir, 'mcp', (ctx) => {
      const title = () => `${fresh()} ${fresh()}`;
      const make = () => createRecord(ctx, { category: 'risk', title: title(), summary: 's' }).ref;
      for (let i = 0; i < 5; i++) make();
      const assessed = () => {
        const ref = make();
        updateRecord(ctx, { ref, expectedRevision: 1, patch: {}, transitionTo: 'under_assessment', reason: 'x' });
        return ref;
      };
      markReviewed(ctx, { refs: Array.from({ length: 5 }, assessed) });
      for (let i = 0; i < 5; i++) lapsedRisk(ctx, title());
    });
    fs.writeFileSync(path.join(dir, '.ekb', 'backups'), 'not a folder');
    fs.mkdirSync(path.join(sb.home, 'backups'), { recursive: true });
    fs.writeFileSync(path.join(sb.home, 'backups', 'global'), 'not a folder');
    openGlobalDb().close();
    const r = session(dir);
    assert.equal(r.code, 0, r.err);
    const m: string = JSON.parse(r.out).systemMessage;
    assert.ok(m.length <= 1500, String(m.length));
    // Both failures, the project's and the global one, survive the cut whole.
    const failed = m.split('\n').filter((l) => l.startsWith('EKB backup failed'));
    assert.equal(failed.length, 2, m);
    assert.ok(failed.some((l) => l.endsWith(`${path.join('backups', 'global')}'`)), m);
  } finally { sb.cleanup(); }
});

test('no backup outside a project (ruling 21)', () => {
  const sb = sandbox();
  try {
    const r = session(sb.mkdir('plain'));
    assert.deepEqual([r.code, r.out], [0, '']);
    assert.equal(fs.existsSync(path.join(sb.home, 'backups')), false);
  } finally { sb.cleanup(); }
});

test('the ship warning warns and never blocks (design)', () => project((dir, ctx) => {
  const ref = risk(ctx);
  for (const tool of ['Bash', 'PowerShell']) {
    const r = pre(dir, 'git push origin main', tool);
    assert.match(pre(dir, '& "C:\\Program Files\\Git\\cmd\\git.exe" push origin main', 'PowerShell').out, /not blocked/);
    assert.equal(r.code, 0, r.err);
    assert.ok(!r.out.includes('permissionDecision'));
    const j = JSON.parse(r.out);
    assert.ok(j.systemMessage.includes(ref));
    assert.ok(j.systemMessage.includes('the command was not blocked'));
    assert.equal(j.hookSpecificOutput.hookEventName, 'PreToolUse');
    assert.equal(j.hookSpecificOutput.additionalContext, j.systemMessage);
  }
}));

test('simple mode: a ship command gets no warning (simple mode)', () => project((dir, ctx) => {
  risk(ctx);
  assert.deepEqual([pre(dir, 'git push origin main').code, pre(dir, 'git push origin main').out], [0, '']);
}, { strict: false }));

test('a bare git push warns on the default branch only (Review Focus 5)', () => project((dir, ctx) => {
  risk(ctx);
  git(dir, 'checkout', '-q', '-B', 'main');
  assert.match(pre(dir, 'git push').out, /not blocked/);
  git(dir, 'checkout', '-q', '-b', 'feature');
  const r = pre(dir, 'git push');
  assert.deepEqual([r.code, r.out], [0, '']);
}));

test('no warning when nothing awaits review, for a command that is not a ship, or outside a project', () => {
  project((dir, ctx) => {
    assert.deepEqual([pre(dir, 'git push origin main').code, pre(dir, 'git push origin main').out], [0, '']);
    risk(ctx);
    assert.deepEqual([pre(dir, 'git status').code, pre(dir, 'git status').out], [0, '']);
  });
  const sb = sandbox();
  try {
    const dir = sb.mkdir('plain');
    const r = pre(dir, 'git push origin main');
    assert.deepEqual([r.code, r.out], [0, '']);
  } finally { sb.cleanup(); }
});

test('a project deploy script warns (ruling 12)', () => project((dir, ctx) => {
  risk(ctx);
  assert.equal(pre(dir, 'npm run deploy').out, '');
  const marker = path.join(dir, '.ekb', 'project.json');
  const m = JSON.parse(fs.readFileSync(marker, 'utf8'));
  fs.writeFileSync(marker, JSON.stringify({ ...m, ship: ['^npm run deploy'] }));
  assert.match(JSON.parse(pre(dir, 'npm run deploy').out).systemMessage, /not blocked/);
}));

test('the ship path cannot block (Review Focus 3)', () => project((dir, ctx) => {
  risk(ctx);
  ctx.project!.db.close();
  fs.rmSync(ctx.project!.loc.dbPath);
  const r = pre(dir, 'git push origin main');
  assert.equal(r.code, 0);
  const j = JSON.parse(r.out);
  assert.match(j.systemMessage, /^EKB unavailable/);
  assert.ok(j.systemMessage.endsWith('review state was not checked before this command.'));
  assert.ok(!r.out.includes('permissionDecision'));
  assert.equal(pre(dir, 'ekb review RISK-1').code, 2);
}));

test('src/hooks holds no SQL (Global Constraints)', () => {
  const dir = path.join(ROOT, 'src', 'hooks');
  for (const f of fs.readdirSync(dir)) {
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    assert.ok(!text.includes('node:sqlite') && !text.includes('.prepare('), f);
  }
});

test('a service module that fails to load never turns the guard into an allow (security review)', () => project((dir) => {
  const call = (command: string) => runWithoutModule(PRE, '/services/review.ts', { cwd: dir, tool_name: 'Bash', tool_input: { command } });
  assert.equal(call('ekb review RISK-1').code, 2);
  const r = call('git push origin main');
  assert.equal(r.code, 0, r.err);
  assert.match(JSON.parse(r.out).systemMessage, /^EKB unavailable/);
  const none = call('ls');
  assert.deepEqual([none.code, none.out], [0, '']);
}));

test('SessionStart still exits 0 when a service module fails to load', () => project((dir) => {
  const r = runWithoutModule(SESSION, '/services/review.ts', { cwd: dir, source: 'startup' });
  assert.equal(r.code, 0, r.err);
  assert.match(JSON.parse(r.out).systemMessage, /^EKB unavailable/);
}));

test('a broken marker is reported for a ship command only (ruling T8a)', () => project((dir) => {
  fs.writeFileSync(path.join(dir, '.ekb', 'project.json'), '{ not json');
  const ls = pre(dir, 'ls');
  assert.deepEqual([ls.code, ls.out], [0, '']);
  const ship = pre(dir, 'git push origin main');
  assert.equal(ship.code, 0);
  assert.match(JSON.parse(ship.out).systemMessage, /^EKB unavailable/);
}));

test('a ship pattern that runs out of time is skipped (ruling 11)', { timeout: 5000 }, () => {
  const t = Date.now();
  assert.equal(isShipCommand('a'.repeat(40) + '!', { branch: () => null, extra: ['^(a+)+b', 'a'] }), false);
  assert.ok(Date.now() - t < 2000);
});

const STOP = [MAIN, 'hook', 'stop'];
const stopIn = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'hooks', 'stop.json'), 'utf8'));
const subStopIn = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'hooks', 'subagent-stop.json'), 'utf8'));
const optIn = (dir: string): void => {
  const marker = path.join(dir, '.ekb', 'project.json');
  fs.writeFileSync(marker, JSON.stringify({ ...JSON.parse(fs.readFileSync(marker, 'utf8')), stop_reminder: true }));
};

test('the stop reminder is opt-in (spec 10.2)', () => project((dir) => {
  const off = run(STOP, { ...stopIn, cwd: dir });
  assert.deepEqual([off.code, off.out], [0, '']);
  optIn(dir);
  for (const input of [stopIn, subStopIn]) {
    const r = run(STOP, { ...input, cwd: dir });
    assert.equal(r.code, 0, r.err);
    const o = JSON.parse(r.out).hookSpecificOutput;
    assert.equal(o.hookEventName, input.hook_event_name);
    assert.ok(o.additionalContext.startsWith('EKB: before you finish, record what should outlast this session'));
    assert.match(o.additionalContext, /one open handoff/);
  }
}));

test('silent when stop_hook_active is set', () => project((dir) => {
  optIn(dir);
  for (const input of [stopIn, subStopIn]) {
    const r = run(STOP, { ...input, cwd: dir, stop_hook_active: true });
    assert.deepEqual([r.code, r.out], [0, '']);
  }
}));

test('the reminder never blocks and is at most 500 characters', () => project((dir) => {
  optIn(dir);
  const r = run(STOP, { ...stopIn, cwd: dir });
  assert.equal(r.code, 0, r.err);
  const j = JSON.parse(r.out);
  assert.equal('decision' in j, false);
  assert.ok(j.hookSpecificOutput.additionalContext.length <= 500);
}));

test('the stop reminder is silent outside a project and on a broken marker (F18)', () => project((dir) => {
  const sb = sandbox();
  try {
    const plain = run(STOP, { ...stopIn, cwd: sb.mkdir('plain') });
    assert.deepEqual([plain.code, plain.out], [0, '']);
  } finally { sb.cleanup(); }
  fs.writeFileSync(path.join(dir, '.ekb', 'project.json'), '{ not json');
  const r = run(STOP, { ...stopIn, cwd: dir });
  assert.deepEqual([r.code, r.out], [0, '']);
}));

test('the stop reminder stays silent and exits 0 when a module fails to load (F18)', () => project((dir) => {
  optIn(dir);
  for (const mod of ['/project/discover.ts', '/hooks/stop.ts']) {
    const r = runWithoutModule(STOP, mod, { ...stopIn, cwd: dir });
    assert.deepEqual([r.code, r.out, r.err], [0, '', ''], mod);
  }
}));

test('SessionStart tells the owner when a newer release is known (owner 2026-12-07)', () => project((dir) => {
  const cache = path.join(process.env.EKB_HOME!, 'update.json');
  const before = session(dir);
  assert.equal(before.code, 0, before.err);
  assert.doesNotMatch(before.out, /is available/);
  fs.writeFileSync(cache, JSON.stringify({ checkedAt: Date.now(), latest: '999.0.0' }));
  const r = session(dir);
  assert.equal(r.code, 0, r.err);
  assert.match(JSON.parse(r.out).systemMessage, /^EKB 999\.0\.0 is available \(this is \d+\.\d+\.\d+\)\. Update: npm install -g https:\/\/github\.com\/scddesign\/ekb\/releases\/download\/v999\.0\.0\/ekb-999\.0\.0\.tgz/m);
}));

// 0.2.4: a record left proposed without awaiting-owner is named at every stop, with or without stop_reminder.
const stranded = (ctx: Ctx): string => createRecord(ctx, { category: 'decision', title: fresh(), summary: 's' }).ref;

test('Stop names records left proposed without awaiting-owner, opt-in or not, and never blocks', () => project((dir, ctx) => {
  assert.deepEqual(run(STOP, { ...stopIn, cwd: dir }).out, '');
  const ref = stranded(ctx);
  for (const input of [stopIn, subStopIn]) {
    const r = run(STOP, { ...input, cwd: dir });
    assert.equal(r.code, 0, r.err);
    const j = JSON.parse(r.out);
    assert.equal('decision' in j, false);
    assert.equal(j.hookSpecificOutput.hookEventName, input.hook_event_name);
    assert.match(j.hookSpecificOutput.additionalContext, new RegExp(`${ref}.*awaiting-owner`, 's'));
    assert.ok(j.hookSpecificOutput.additionalContext.length <= 500);
  }
  assert.deepEqual(run(STOP, { ...stopIn, cwd: dir, stop_hook_active: true }).out, '');
  optIn(dir);
  const both = JSON.parse(run(STOP, { ...stopIn, cwd: dir }).out).hookSpecificOutput.additionalContext;
  assert.ok(both.includes(ref) && both.includes('record what should outlast this session'), both);
}));

test('Stop stays within 500 characters with many records left proposed', () => project((dir, ctx) => {
  for (let i = 0; i < 60; i++) stranded(ctx);
  const r = run(STOP, { ...stopIn, cwd: dir });
  assert.equal(r.code, 0, r.err);
  assert.ok(JSON.parse(r.out).hookSpecificOutput.additionalContext.length <= 500);
}));

// 0.2.5: a final message that asks the owner something names the record that tracks it.
test('unrecordedOwnerAsk flags an ask with no ref in its paragraph, and only that', () => {
  const yes = [
    '3. **Decide on "Erase my data" for the last admin.** It is left as is until you decide.',
    'This one is your call.',
    'It needs the owner\'s approval before production.',
    'Paragraph one cites ADR-111.\n\nThis other one is your decision.',
  ];
  for (const t of yes) assert.equal(unrecordedOwnerAsk(t), true, t);
  const no = [
    '3. **Decide on erase-my-data (ADR-111)** for the last admin.',
    'Your call: see OI-5.', 'Waiting for the owner on global:STD-3.',
    'All tests passed and the branch is merged.', '', null, 42,
  ];
  for (const t of no) assert.equal(unrecordedOwnerAsk(t), false, String(t));
});

test('Stop flags a final message that asks the owner without a ref, never blocks, and fits with the other texts', () => project((dir, ctx) => {
  const ask = 'Done. Decide on the erase rule for the last admin.';
  assert.deepEqual(run(STOP, { ...stopIn, cwd: dir, last_assistant_message: 'Done. Recorded as ADR-1; decide on it when ready.' }).out, '');
  for (const input of [stopIn, subStopIn]) {
    const r = run(STOP, { ...input, cwd: dir, last_assistant_message: ask });
    assert.equal(r.code, 0, r.err);
    const j = JSON.parse(r.out);
    assert.equal('decision' in j, false);
    assert.match(j.hookSpecificOutput.additionalContext, /asks the owner something but cites no record/);
  }
  assert.deepEqual(run(STOP, { ...stopIn, cwd: dir, last_assistant_message: ask, stop_hook_active: true }).out, '');
  for (let i = 0; i < 60; i++) stranded(ctx);
  optIn(dir);
  const all = JSON.parse(run(STOP, { ...stopIn, cwd: dir, last_assistant_message: ask }).out).hookSpecificOutput.additionalContext;
  assert.ok(all.length <= 500, String(all.length));
  assert.ok(all.includes('cites no record') && all.includes('awaiting-owner'), all);
}));
