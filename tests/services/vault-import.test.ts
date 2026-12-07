import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openProjectDb } from '../../src/db/open.ts';
import { initProject, type ProjectLocation } from '../../src/project/discover.ts';
import { CONTENT_COLUMNS, contentSha } from '../../src/db/contentSha.ts';
import { getEntry } from '../../src/repo/entries.ts';
import { EkbError } from '../../src/repo/errors.ts';
import { addComponent } from '../../src/services/admin.ts';
import { withContext } from '../../src/services/context.ts';
import { exportVault } from '../../src/services/export.ts';
import { searchRecords } from '../../src/services/read.ts';
import { archiveRecord, createRecord, linkRecords, updateRecord } from '../../src/services/records.ts';
import { markReviewed, reviewLists } from '../../src/services/review.ts';
import { initWithVault } from '../../src/services/vaultImport.ts';
import { approve } from '../fixture.ts';
import { sandbox } from '../helpers.ts';

type Sb = ReturnType<typeof sandbox>;
type Row = Record<string, unknown>;
type Old = { loc: ProjectLocation; ki: string; risk: string; ll: string };

function inSandbox(fn: (sb: Sb) => void): void {
  const sb = sandbox();
  try { fn(sb); } finally { sb.cleanup(); }
}

const code = (c: string) => (e: unknown) => e instanceof EkbError && e.code === c;

/** A project built through the services: an issue through three revisions and a transition, an owner-reviewed accepted
 * risk, an archived lesson, a relationship, a component and one approvals row. */
function rich(sb: Sb): Old {
  const root = sb.mkdir('old');
  sb.gitInit(root);
  const loc = initProject(root, { name: 'old', db: 'local' });
  const refs = withContext(root, 'cli', (ctx) => {
    addComponent(ctx, { key: 'api', pathGlobs: ['server/**'] });
    const ki = createRecord(ctx, { category: 'known_issue', title: 'Tunnel drops on reconnect', summary: 'The tunnel drops',
      body: 'Restart the tunnel after a reconnect.', severity: 'medium', tags: ['net'] });
    updateRecord(ctx, { ref: ki.ref, expectedRevision: 1, patch: { body: 'Restart the tunnel after every reconnect.' }, reason: 'clearer' });
    updateRecord(ctx, { ref: ki.ref, expectedRevision: 2, patch: {}, transitionTo: 'investigating', reason: 'looking' });
    const risk = createRecord(ctx, { category: 'risk', title: 'Shared dev database is reachable', summary: 'Anyone on the VPN',
      body: 'The dev database listens on every interface.', severity: 'high', ext: { likelihood: 2 } });
    let rev = 1;
    for (const s of ['under_assessment', 'pending_acceptance', 'accepted']) {
      rev = updateRecord(ctx, { ref: risk.ref, expectedRevision: rev, patch: {}, transitionTo: s, reason: `to ${s}` }).revision;
    }
    markReviewed(ctx, { refs: [risk.ref] });
    const ll = createRecord(ctx, { category: 'lesson', title: 'Check the logs first', summary: 'Logs first',
      body: 'Look at the logs before anything else.' });
    linkRecords(ctx, { fromRef: ll.ref, toRef: ki.ref, type: 'relates_to' });
    archiveRecord(ctx, { ref: ll.ref, expectedRevision: 1, reason: 'old news' });
    return { loc, ki: ki.ref, risk: risk.ref, ll: ll.ref };
  });
  // The context's connection is hardened against approvals writes; the fixture row goes in on a plain one.
  const db = openProjectDb(loc);
  try {
    const e = getEntry(db, refs.ki)!;
    approve(db, { entryId: e.id, revision: e.revision, baseSha: e.contentSha, kind: 'transition', toStatus: 'confirmed' });
  } finally { db.close(); }
  return refs;
}

const REVIEW = ['review_required', 'reviewed_revision', 'reviewed_by', 'reviewed_at', 'review_note'];

function query(file: string, sql: string, ...args: string[]): Row[] {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return JSON.parse(JSON.stringify(db.prepare(sql).all(...args))) as Row[]; } finally { db.close(); }
}

/** entries without the review columns, and every revisions, relationships, approvals and audit_events row. */
function dump(file: string): Record<string, Row[]> {
  return {
    entries: query(file, 'SELECT * FROM entries ORDER BY rid')
      .map((e) => Object.fromEntries(Object.entries(e).filter(([k]) => !REVIEW.includes(k)))),
    revisions: query(file, 'SELECT * FROM revisions ORDER BY entry_id, revision'),
    relationships: query(file, 'SELECT * FROM relationships ORDER BY rowid'),
    approvals: query(file, 'SELECT * FROM approvals ORDER BY id'),
    audit_events: query(file, 'SELECT * FROM audit_events ORDER BY id'),
  };
}

let n = 0;
/** Exports old as a vault and copies it to docs/kb of a new git folder; returns that folder. */
function vaultInto(sb: Sb, old: Old): string {
  const out = path.join(sb.mkdir(`exp${++n}`), 'vault');
  withContext(old.loc.root, 'cli', (ctx) => exportVault(ctx, 'project', out));
  const dir = sb.mkdir(`new${n}`);
  sb.gitInit(dir);
  fs.cpSync(out, path.join(dir, 'docs', 'kb'), { recursive: true });
  return dir;
}

const kb = (dir: string, ...p: string[]) => path.join(dir, 'docs', 'kb', ...p);
const noteOf = (dir: string, cat: string, ref: string): string => {
  const f = fs.readdirSync(kb(dir, cat)).find((x) => x.startsWith(`${ref}-`))!;
  return kb(dir, cat, f);
};
const rewrite = (file: string, fn: (s: string) => string) => fs.writeFileSync(file, fn(fs.readFileSync(file, 'utf8')));
const entry = (file: string, ref: string): Row => query(file, 'SELECT * FROM entries WHERE ref = ? OR source_key = ?', ref, ref)[0]!;
const revs = (file: string, ref: string): Row[] =>
  query(file, 'SELECT r.* FROM revisions r JOIN entries e ON e.id = r.entry_id WHERE e.ref = ? ORDER BY r.revision', ref);

test('a vault restores every record and every revision into a new project (spec 9.1)', () => inSandbox((sb) => {
  const old = rich(sb);
  const before = dump(old.loc.dbPath);
  const dir = vaultInto(sb, old);
  const r = initWithVault(dir, {});
  assert.equal(r.state, 'created');
  assert.equal(r.loc.marker.id, old.loc.marker.id);
  const after = dump(r.loc.dbPath);
  for (const k of ['entries', 'revisions', 'relationships']) assert.deepEqual(after[k], before[k], k);
  // The file's approvals and audit trail are not restored; one row of EKB's own records the restore.
  assert.deepEqual(after.approvals, []);
  assert.deepEqual(after.audit_events!.map((a) => [a.action, a.channel, JSON.parse(String(a.detail))]), [['restore', 'migration',
    { entries: 3, revisions: before.revisions!.length, skipped: { approvals: 1, audit_events: before.audit_events!.length, consultation_events: 0, workflow_runs: 0 } }]]);
  assert.equal(r.import!.restored, before.entries!.length);
  assert.equal(r.import!.revisions, before.revisions!.length);
  assert.deepEqual([r.import!.edited, r.import!.created, r.import!.problems], [[], [], []]);
  assert.equal(r.import!.unchanged, 3);
  const found = withContext(dir, 'cli', (ctx) => searchRecords(ctx, { query: 'interface' }).results.map((x) => x.ref));
  assert.deepEqual(found, [old.risk]);
}));

test('review marks do not come back (Owner question 1; spec 12)', () => inSandbox((sb) => {
  const old = rich(sb);
  assert.equal(entry(old.loc.dbPath, old.risk).reviewed_by, 'owner');
  const check = (dir: string) => {
    const r = initWithVault(dir, {});
    assert.deepEqual(query(r.loc.dbPath, 'SELECT reviewed_by FROM entries WHERE reviewed_by IS NOT NULL'), []);
    assert.equal(entry(r.loc.dbPath, old.risk).review_required, 1);
    const unreviewed = withContext(dir, 'cli', (ctx) => reviewLists(ctx).unreviewed.map((i) => i.ref));
    assert.ok(unreviewed.includes(old.risk));
    fs.rmSync(dir, { recursive: true, force: true });
  };
  check(vaultInto(sb, old));
  const planted = vaultInto(sb, old);
  rewrite(kb(planted, '_ekb', 'export.json'), (s) => {
    const doc = JSON.parse(s) as { tables: Record<string, Row[]> };
    for (const e of doc.tables.entries!) {
      if (e.ref !== old.risk) continue;
      Object.assign(e, { reviewed_by: 'owner', review_required: 0, reviewed_revision: e.revision, reviewed_at: '2026-12-01T00:00:00.000Z' });
    }
    return JSON.stringify(doc);
  });
  check(planted);
}));

/** A lesson that was never in the old project, with a valid snapshot, added to export.json by hand. */
function plantEntry(doc: { tables: Record<string, Row[]> }): string {
  const src = doc.tables.revisions!.find((r) => JSON.parse(String(r.snapshot)).category === 'lesson')!;
  const snap: Row = { ...JSON.parse(String(src.snapshot)) as Row, rid: 99, id: '01PLANTED0000000000000000', ref: 'LL-99',
    title: 'Planted lesson', archived_at: null, revision: 1, last_reason: 'created' };
  snap.content_sha = contentSha(CONTENT_COLUMNS.map((c) => snap[c]));
  doc.tables.revisions!.push({ ...src, entry_id: snap.id, revision: 1, snapshot: JSON.stringify(snap) });
  doc.tables.entries!.push({ ...snap, review_required: 0, reviewed_by: 'owner', reviewed_revision: 1 });
  return 'LL-99';
}

test('every restored record comes back flagged and unreviewed, a planted one too (Owner question 1)', () => inSandbox((sb) => {
  const old = rich(sb);
  assert.equal(entry(old.loc.dbPath, old.ll).review_required, 0);
  assert.equal(entry(old.loc.dbPath, old.risk).review_required, 1);
  const dir = vaultInto(sb, old);
  let planted = '';
  rewrite(kb(dir, '_ekb', 'export.json'), (s) => {
    const doc = JSON.parse(s) as { tables: Record<string, Row[]> };
    planted = plantEntry(doc);
    return JSON.stringify(doc);
  });
  const r = initWithVault(dir, {});
  assert.equal(r.import!.restored, 4);
  const unreviewed = withContext(dir, 'cli', (ctx) => reviewLists(ctx).unreviewed.map((i) => i.ref)).sort();
  assert.deepEqual(unreviewed, [old.ki, old.ll, old.risk, planted].sort());
}));

test('approvals and audit rows in export.json are not restored as history (security review)', () => inSandbox((sb) => {
  const old = rich(sb);
  const dir = vaultInto(sb, old);
  rewrite(kb(dir, '_ekb', 'export.json'), (s) => {
    const doc = JSON.parse(s) as { tables: Record<string, Row[]> };
    const a = doc.tables.audit_events!.at(-1)!;
    doc.tables.audit_events!.push({ ...a, id: 999, actor: 'owner', channel: 'cli', action: 'gate_override', detail: '{"gate":"ship"}' });
    const p = doc.tables.approvals![0]!;
    doc.tables.approvals!.push({ ...p, id: 999, rationale: 'planted' });
    return JSON.stringify(doc);
  });
  const r = initWithVault(dir, {});
  assert.deepEqual(query(r.loc.dbPath, "SELECT id FROM audit_events WHERE action = 'gate_override' OR id = 999"), []);
  assert.deepEqual(query(r.loc.dbPath, 'SELECT id FROM approvals'), []);
}));

test('gate evidence in export.json (runs, consultations) is not restored (security review)', () => inSandbox((sb) => {
  const old = rich(sb);
  const dir = vaultInto(sb, old);
  rewrite(kb(dir, '_ekb', 'export.json'), (s) => {
    const doc = JSON.parse(s) as { tables: Record<string, Row[]> };
    doc.tables.workflow_runs!.push({ id: 'planted-run', kind: 'gate', suite: 'all', command: 'npm test', session_id: 's',
      git_branch: 'main', git_commit: 'abc', started_at: '2026-12-01T00:00:00.000Z', finished_at: '2026-12-01T00:01:00.000Z',
      result: 'pass', precondition_results: '[]', failure_class: null, summary: 'planted' });
    doc.tables.consultation_events!.push({ id: 999, at: '2026-12-01T00:00:00.000Z', session_id: 's', agent_id: null,
      agent_type: null, tool: 'ekb_search', stage: null, role: null, query: '{}', returned: '[]', blocking: '[]', overflow: 0,
      git_head: null, expires_at: '2099-01-01T00:00:00.000Z' });
    return JSON.stringify(doc);
  });
  const r = initWithVault(dir, {});
  assert.deepEqual(query(r.loc.dbPath, 'SELECT id FROM workflow_runs'), []);
  assert.deepEqual(query(r.loc.dbPath, 'SELECT id FROM consultation_events'), []);
  const row = query(r.loc.dbPath, "SELECT detail FROM audit_events WHERE action = 'restore'");
  assert.equal(row.length, 1);
  const skipped = JSON.parse(String(row[0]!.detail)).skipped as Row;
  assert.deepEqual([skipped.workflow_runs, skipped.consultation_events], [1, 1]);
}));

test('an orphaned database with the id of the vault is refused, not attached (ruling 18)', () => inSandbox((sb) => {
  const old = rich(sb);
  const dir = vaultInto(sb, old);
  const orphan = sb.mkdir('orphan');
  initProject(orphan, { name: 'orphan', db: 'profile', id: old.loc.marker.id });
  const held = withContext(orphan, 'cli', (ctx) => {
    createRecord(ctx, { category: 'decision', title: 'Use port 8443', summary: 'Pick 8443' });
    return ctx.project!.loc.dbPath;
  });
  fs.rmSync(orphan, { recursive: true, force: true });
  assert.throws(() => initWithVault(dir, { db: 'profile' }), (e: unknown) => code('VALIDATION')(e) && String((e as Error).message).includes(held));
  assert.ok(!fs.existsSync(path.join(dir, '.ekb', 'project.json')));
  assert.equal(query(held, 'SELECT ref FROM entries').length, 1);
}));

test('a note edited since the export becomes a new unreviewed revision (spec 9.1)', () => inSandbox((sb) => {
  const old = rich(sb);
  const before = dump(old.loc.dbPath);
  const dir = vaultInto(sb, old);
  rewrite(noteOf(dir, 'known_issue', old.ki), (s) => s.replace('Restart the tunnel after every reconnect.', 'Restart the tunnel and the agent.'));
  const r = initWithVault(dir, {});
  assert.deepEqual(r.import!.edited, [old.ki]);
  const h = revs(r.loc.dbPath, old.ki);
  assert.equal(h.length, 4);
  assert.equal(JSON.parse(String(h[3]!.snapshot)).body, 'Restart the tunnel and the agent.');
  assert.equal(h[3]!.changed_by, os.userInfo().username);
  assert.equal(h[3]!.reason, 'edited in the vault');
  assert.equal(entry(r.loc.dbPath, old.ki).review_required, 1);
  const kiId = entry(r.loc.dbPath, old.ki).id;
  const others = (d: Record<string, Row[]>) => d.revisions!.filter((x) => x.entry_id !== kiId);
  assert.deepEqual(others(dump(r.loc.dbPath)), others(before));
}));

test('a note added by hand becomes a new record (spec 9.1)', () => inSandbox((sb) => {
  const old = rich(sb);
  const dir = vaultInto(sb, old);
  fs.writeFileSync(kb(dir, 'lesson', 'my-note.md'), '# Check the tunnel first\n\nAlways look at the tunnel before the app.\n');
  fs.writeFileSync(kb(dir, 'known_issue', 'again.md'), '# Tunnel drops on reconnect\n\n> The tunnel drops\n\nSeen again today.\n');
  const r = initWithVault(dir, {});
  assert.deepEqual(r.import!.problems, []);
  assert.equal(r.import!.created.length, 2);
  const mine = entry(r.loc.dbPath, 'vault:lesson/my-note.md');
  assert.deepEqual([mine.category, mine.status, mine.review_required, mine.title, mine.summary, mine.source],
    ['lesson', 'proposed', 1, 'Check the tunnel first', 'Always look at the tunnel before the app.', 'vault']);
  assert.ok(r.import!.created.includes(String(mine.ref)));
  const again = entry(r.loc.dbPath, 'vault:known_issue/again.md');
  assert.ok(r.import!.created.includes(String(again.ref)));
  assert.notEqual(again.ref, old.ki);
  assert.equal(query(r.loc.dbPath, "SELECT 1 FROM audit_events WHERE action = 'acknowledge_candidates' AND entry_id = ?", String(again.id)).length, 1);
  const imp = query(r.loc.dbPath, "SELECT detail FROM audit_events WHERE action = 'import'");
  assert.equal(imp.length, 1);
  assert.deepEqual(JSON.parse(String(imp[0]!.detail)).created, r.import!.created);
}));

test('running it again changes nothing (spec 9.1)', () => inSandbox((sb) => {
  const old = rich(sb);
  const dir = vaultInto(sb, old);
  rewrite(noteOf(dir, 'known_issue', old.ki), (s) => s.replace('every reconnect', 'each reconnect'));
  fs.writeFileSync(kb(dir, 'lesson', 'my-note.md'), '# Check the tunnel first\n\nAlways look at the tunnel before the app.\n');
  const first = initWithVault(dir, {});
  assert.equal(first.import!.edited.length + first.import!.created.length, 2);
  const after = dump(first.loc.dbPath);
  const r = initWithVault(dir, {});
  assert.equal(r.state, 'existing');
  assert.deepEqual(dump(r.loc.dbPath), after);
  assert.deepEqual([r.import!.restored, r.import!.revisions, r.import!.edited, r.import!.created], [0, 0, [], []]);
}));

test('a note left behind while EKB moved on is not an edit (ruling 17)', () => inSandbox((sb) => {
  const old = rich(sb);
  const dir = vaultInto(sb, old);
  rewrite(noteOf(dir, 'known_issue', old.ki), (s) => s.replace('every reconnect', 'each reconnect'));
  const first = initWithVault(dir, {});
  assert.deepEqual(first.import!.edited, [old.ki]);
  withContext(dir, 'cli', (ctx) => {
    for (const ref of [old.ki, old.risk]) {
      const rev = getEntry(ctx.project!.db, ref)!.revision;
      updateRecord(ctx, { ref, expectedRevision: rev, patch: { body: 'Moved on in EKB.' }, reason: 'later' });
    }
  });
  const counts = () => [revs(first.loc.dbPath, old.ki).length, revs(first.loc.dbPath, old.risk).length];
  const was = counts();
  const r = initWithVault(dir, {});
  assert.deepEqual(r.import!.edited, []);
  assert.deepEqual(counts(), was);
}));

test('an untouched note rewritten by Obsidian is not an edit (Review Focus 1)', () => inSandbox((sb) => {
  const old = rich(sb);
  const dir = vaultInto(sb, old);
  rewrite(noteOf(dir, 'known_issue', old.ki), (s) => s.replace('tags: ["net"]', 'tags:\n  - net')
    .replace(`# ${old.ki} Tunnel drops on reconnect`, `# ${old.ki} Tunnel drops on reconnect `).replaceAll('\n', '\r\n'));
  assert.match(fs.readFileSync(noteOf(dir, 'known_issue', old.ki), 'utf8'), /tags:\r\n {2}- net/);
  const r = initWithVault(dir, {});
  assert.deepEqual(r.import!.edited, []);
  assert.equal(r.import!.unchanged, 3);
}));

test('a note that cannot be imported is reported and the rest still import (spec 9.1)', () => inSandbox((sb) => {
  const old = rich(sb);
  const dir = vaultInto(sb, old);
  const bad = noteOf(dir, 'known_issue', old.ki);
  rewrite(bad, (s) => s.replace('Restart the tunnel after every reconnect.', 'Log in with password=hunter2 then restart.'));
  rewrite(noteOf(dir, 'risk', old.risk), (s) => s.replace('listens on every interface', 'listens on all interfaces'));
  const r = initWithVault(dir, {});
  assert.equal(r.import!.problems.length, 1);
  assert.ok(r.import!.problems[0]!.startsWith(`${bad}: VALIDATION: `), r.import!.problems[0]);
  assert.deepEqual(r.import!.edited, [old.risk]);
  assert.equal(revs(r.loc.dbPath, old.ki).length, 3);
}));

test('a status changed in a note is not imported (ruling 16)', () => inSandbox((sb) => {
  const old = rich(sb);
  const dir = vaultInto(sb, old);
  rewrite(noteOf(dir, 'known_issue', old.ki), (s) => s.replace('status: investigating', 'status: closed'));
  const r = initWithVault(dir, {});
  assert.deepEqual(r.import!.edited, []);
  assert.equal(entry(r.loc.dbPath, old.ki).status, 'investigating');
}));

test('an export that cannot be replayed leaves no project (ruling 18)', () => inSandbox((sb) => {
  const old = rich(sb);
  const gone = (dir: string) => {
    assert.ok(!fs.existsSync(path.join(dir, '.ekb', 'project.json')));
    assert.ok(!fs.existsSync(path.join(dir, '.ekb', 'ekb.db')));
  };
  const dir = vaultInto(sb, old);
  rewrite(kb(dir, '_ekb', 'export.json'), (s) => {
    const doc = JSON.parse(s) as { tables: Record<string, Row[]> };
    const r = doc.tables.revisions![1]!;
    r.snapshot = JSON.stringify({ ...JSON.parse(String(r.snapshot)), content_sha: 'f'.repeat(64) });
    return JSON.stringify(doc);
  });
  assert.throws(() => initWithVault(dir, {}), code('CONTENT_SHA'));
  gone(dir);
  // A snapshot that carries a review column, or a row with a column name EKB does not know, is refused, not written.
  for (const plant of [(t: Record<string, Row[]>) => {
    const r = t.revisions!.at(-1)!;
    r.snapshot = JSON.stringify({ ...JSON.parse(String(r.snapshot)), reviewed_by: 'owner' });
  }, (t: Record<string, Row[]>) => { t.components![0]!['key) VALUES (1); --'] = 'x'; }]) {
    const d = vaultInto(sb, old);
    rewrite(kb(d, '_ekb', 'export.json'), (s) => {
      const doc = JSON.parse(s) as { tables: Record<string, Row[]> };
      plant(doc.tables);
      return JSON.stringify(doc);
    });
    assert.throws(() => initWithVault(d, {}), code('VALIDATION'));
    gone(d);
  }
  for (const change of [{ format: 'other' }, { schema_version: 99 }]) {
    const d = vaultInto(sb, old);
    rewrite(kb(d, '_ekb', 'export.json'), (s) => JSON.stringify({ ...JSON.parse(s), ...change }));
    assert.throws(() => initWithVault(d, {}), code('VALIDATION'));
    assert.ok(!fs.existsSync(path.join(d, '.ekb')));
  }
}));

test('a database that already holds records is not given the export (ruling 18)', () => inSandbox((sb) => {
  const old = rich(sb);
  const dir = vaultInto(sb, old);
  fs.renameSync(path.join(dir, 'docs'), path.join(dir, 'later'));
  const made = initWithVault(dir, {});
  assert.equal(made.import, null);
  const mine = withContext(dir, 'cli', (ctx) => createRecord(ctx, { category: 'decision', title: 'Use port 8443', summary: 'Pick 8443' }));
  fs.renameSync(path.join(dir, 'later'), path.join(dir, 'docs'));
  const r = initWithVault(dir, {});
  assert.equal(r.state, 'existing');
  assert.equal(r.import!.restored, 0);
  assert.deepEqual(r.import!.problems, []);
  assert.equal(r.import!.created.length, 3);
  assert.equal(revs(r.loc.dbPath, mine.ref).length, 1);
  assert.notEqual(r.loc.marker.id, old.loc.marker.id);
}));

test('a folder without _ekb/export.json is not a vault', () => inSandbox((sb) => {
  const dir = sb.mkdir('plain');
  sb.gitInit(dir);
  fs.mkdirSync(kb(dir, 'decisions'), { recursive: true });
  fs.writeFileSync(kb(dir, 'decisions', 'x.md'), '---\nid: ADR-001\ntype: decision\nstatus: accepted\n---\n\n# Use Postgres\n\nBecause.\n');
  const r = initWithVault(dir, {});
  assert.equal(r.import, null);
  assert.deepEqual(query(r.loc.dbPath, 'SELECT id FROM entries'), []);
}));

test('a vault whose project is still in use elsewhere is refused (one brain)', () => inSandbox((sb) => {
  const old = rich(sb);
  const first = vaultInto(sb, old);
  initWithVault(first, {});
  const second = vaultInto(sb, old);
  assert.throws(() => initWithVault(second, {}), code('VALIDATION'));
  assert.ok(!fs.existsSync(path.join(second, '.ekb')));
}));
