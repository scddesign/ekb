import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { CONTENT_COLUMNS, contentSha } from '../../src/db/contentSha.ts';
import { openProjectDb } from '../../src/db/open.ts';
import { findProject, initProject } from '../../src/project/discover.ts';
import { approve, insertEntry, updateEntry } from '../fixture.ts';
import { sandbox, tempDb } from '../helpers.ts';

function withDb(fn: (db: ReturnType<typeof tempDb>['db']) => void): void {
  const t = tempDb();
  try { fn(t.db); } finally { t.cleanup(); }
}

test('insert must use the initial status', () => withDb((db) => {
  assert.throws(() => insertEntry(db, { category: 'risk', ref: 'RISK-1', status: 'accepted' }), /EKB:INITIAL_STATUS/);
}));

test('insert cannot claim approved or verified', () => withDb((db) => {
  assert.throws(() => insertEntry(db, { epistemic: 'approved' }), /EKB:EPISTEMIC/);
  assert.throws(() => insertEntry(db, { epistemic: 'verified' }), /EKB:EPISTEMIC/);
}));

test('insert cannot carry risk approval fields', () => withDb((db) => {
  assert.throws(
    () => insertEntry(db, { category: 'risk', ref: 'RISK-2', status: 'identified', ext: '{"approver":"x"}' }),
    /EKB:RISK_APPROVAL_FIELDS/);
  assert.throws(
    () => insertEntry(db, { category: 'risk', ref: 'RISK-3', status: 'identified', ext: '{"approval_date":"x"}' }),
    /EKB:RISK_APPROVAL_FIELDS/);
}));

test('insert must start at revision 1', () => withDb((db) => {
  assert.throws(() => insertEntry(db, { revision: 2 }), /EKB:REVISION/);
}));

test('wrong content sha is refused', () => withDb((db) => {
  assert.throws(() => insertEntry(db, { content_sha: 'x' }), /EKB:CONTENT_SHA/);
  const e = insertEntry(db);
  assert.throws(() => db.prepare("UPDATE entries SET title = 'Other title', revision = 2 WHERE id = ?").run(e.id as string),
    /EKB:CONTENT_SHA/);
}));

test('revision must increase by exactly one', () => withDb((db) => {
  const e = insertEntry(db);
  assert.throws(() => updateEntry(db, e.id as string, { title: 'New title', revision: 3 }), /EKB:REVISION/);
  updateEntry(db, e.id as string, { title: 'New title' });
}));

test('unknown transition is refused', () => withDb((db) => {
  const e = insertEntry(db);
  assert.throws(() => updateEntry(db, e.id as string, { status: 'closed' }), /EKB:INVALID_TRANSITION/);
  updateEntry(db, e.id as string, { status: 'investigating' });
}));

test('verified needs verification evidence', () => withDb((db) => {
  const e = insertEntry(db, { status: 'open' });
  const id = e.id as string;
  for (const s of ['investigating', 'confirmed', 'in_progress', 'resolved']) updateEntry(db, id, { status: s });
  assert.throws(() => updateEntry(db, id, { status: 'verified', evidence: '[]' }), /EKB:EVIDENCE_REQUIRED/);
  updateEntry(db, id, { status: 'verified', evidence: '[{"kind":"verification","ref":"run-1","result":"pass"}]' });
}));

test('every write leaves a revision', () => withDb((db) => {
  const e = insertEntry(db);
  const id = e.id as string;
  updateEntry(db, id, { title: 'Second title' });
  updateEntry(db, id, { title: 'Third title', last_reason: 'because' });
  const rows = db.prepare('SELECT * FROM revisions WHERE entry_id = ? ORDER BY revision').all(id);
  assert.deepEqual(rows.map((r) => r.revision), [1, 2, 3]);
  assert.equal(JSON.parse(rows[2]!.snapshot as string).title, 'Third title');
  assert.equal(rows[2]!.reason, 'because');
}));

test('history is immutable', () => withDb((db) => {
  const e = insertEntry(db);
  db.prepare("INSERT INTO audit_events (at, actor, channel, action) VALUES ('2026-12-04T10:00:00.000Z','a','cli','x')").run();
  for (const sql of [
    'DELETE FROM entries',
    'UPDATE revisions SET reason = 1',
    'DELETE FROM revisions',
    'UPDATE audit_events SET actor = 1',
    'DELETE FROM audit_events',
    'UPDATE meta SET name = 1',
    'DELETE FROM meta',
  ]) assert.throws(() => db.exec(sql), /EKB:IMMUTABLE/, sql);
  assert.ok(e);
}));

test('second open while the first stays open yields a single meta row (sequential, not a race)', () => {
  const sb = sandbox();
  try {
    const dir = sb.mkdir('proj');
    sb.gitInit(dir);
    initProject(dir, { name: 'temp', db: 'profile' });
    const loc = findProject(dir)!;
    const a = openProjectDb(loc);
    const b = openProjectDb(loc);
    assert.equal(b.prepare('SELECT count(*) AS n FROM meta').get()!.n, 1);
    a.close();
    b.close();
  } finally {
    sb.cleanup();
  }
});

test('INSERT OR REPLACE cannot rewrite history', () => withDb((db) => {
  const e = insertEntry(db, { last_reason: 'orig' });
  const id = e.id as string;
  assert.throws(() => db.prepare(
    "INSERT OR REPLACE INTO revisions (entry_id, revision, snapshot, changed_at, changed_by, reason) VALUES (?, 1, '{}', '2026-12-04T10:00:00.000Z', 'x', 'forged')",
  ).run(id), /EKB:IMMUTABLE/);
  assert.equal(db.prepare('SELECT reason FROM revisions WHERE entry_id = ?').get(id)!.reason, 'orig');
  db.prepare("INSERT INTO audit_events (id, at, actor, channel, action) VALUES (7, '2026-12-04T10:00:00.000Z','a','cli','x')").run();
  assert.throws(() => db.prepare(
    "INSERT OR REPLACE INTO audit_events (id, at, actor, channel, action) VALUES (7, '2026-12-04T10:00:00.000Z','b','cli','y')",
  ).run(), /EKB:IMMUTABLE/);
  assert.equal(db.prepare('SELECT actor FROM audit_events WHERE id = 7').get()!.actor, 'a');
  const before = db.prepare('SELECT project_id FROM meta').get()!.project_id;
  db.prepare("INSERT OR REPLACE INTO meta (id, scope, project_id, name, created_at) VALUES (1,'project','evil','n','2026-12-04T10:00:00.000Z')").run();
  assert.equal(db.prepare('SELECT project_id FROM meta').get()!.project_id, before);
  assert.equal(db.prepare('SELECT count(*) AS n FROM meta').get()!.n, 1);
}));

test('identity fields cannot change on update', () => withDb((db) => {
  const e = insertEntry(db);
  const id = e.id as string;
  assert.throws(() => updateEntry(db, id, { category: 'debt' }), /EKB:IMMUTABLE/);
  assert.throws(() => updateEntry(db, id, { ref: 'KI-999' }), /EKB:IMMUTABLE/);
  assert.throws(() => updateEntry(db, id, { created_by: 'someone' }), /EKB:IMMUTABLE/);
  assert.throws(() => updateEntry(db, id, { created_at: '2026-01-01T00:00:00.000Z' }), /EKB:IMMUTABLE/);
  assert.throws(() => db.prepare('UPDATE entries SET id = ?, revision = 2 WHERE id = ?').run('01ZZ', id), /EKB:IMMUTABLE/);
}));

test('epistemic verified on update needs verification evidence', () => withDb((db) => {
  const id = insertEntry(db, { category: 'lesson', ref: 'LL-1', status: 'proposed' }).id as string;
  assert.throws(() => updateEntry(db, id, { epistemic: 'verified' }), /EKB:EVIDENCE_REQUIRED/);
  updateEntry(db, id, { epistemic: 'verified', evidence: '[{"kind":"verification","ref":"r","result":"pass"}]' });
}));

test('risk update cannot carry approval fields', () => withDb((db) => {
  const id = insertEntry(db, { category: 'risk', ref: 'RISK-9', status: 'identified' }).id as string;
  assert.throws(() => updateEntry(db, id, { ext: '{"approver":"x"}' }), /EKB:RISK_APPROVAL_FIELDS/);
  assert.throws(() => updateEntry(db, id, { ext: '{"approval_date":"x"}' }), /EKB:RISK_APPROVAL_FIELDS/);
}));

test('evidence must be an array to count', () => withDb((db) => {
  const id = insertEntry(db, { category: 'lesson', ref: 'LL-2', status: 'proposed' }).id as string;
  assert.throws(() => updateEntry(db, id, { epistemic: 'verified', evidence: '{"a":{"kind":"verification"}}' }),
    /EKB:EVIDENCE_REQUIRED/);
  const ki = insertEntry(db).id as string;
  for (const x of ['investigating', 'confirmed', 'in_progress', 'resolved']) updateEntry(db, ki, { status: x });
  assert.throws(() => updateEntry(db, ki, { status: 'verified', evidence: '{"a":{"kind":"verification"}}' }),
    /EKB:EVIDENCE_REQUIRED/);
}));

test('INSERT OR REPLACE cannot delete an entry, even with foreign keys off', () => withDb((db) => {
  db.exec('PRAGMA foreign_keys=OFF');
  const victim = insertEntry(db, { ref: 'KI-900', source_key: 'sk-900' });
  // One replacement collides on ref, the other on source_key.
  for (const [newId, ref] of [['01REPLACE0', 'KI-900'], ['01REPLACE1', 'KI-901']] as const) {
    const row: Record<string, unknown> = { ...victim, id: newId, ref };
    row.content_sha = contentSha(CONTENT_COLUMNS.map((c) => row[c]));
    const cols = Object.keys(row);
    assert.throws(() => db.prepare(`INSERT OR REPLACE INTO entries (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`)
      .run(...(Object.values(row) as never[])), /EKB:IMMUTABLE/, ref);
    assert.equal(db.prepare('SELECT count(*) AS n FROM entries WHERE id = ?').get(victim.id as string)!.n, 1, ref);
  }
}));

test('a forged future revisions row is refused and does not block updates', () => withDb((db) => {
  const id = insertEntry(db).id as string;
  assert.throws(() => db.prepare(
    "INSERT INTO revisions (entry_id, revision, snapshot, changed_at, changed_by, reason) VALUES (?, 2, '{}', '2026-12-04T10:00:00.000Z', 'x', 'forged')",
  ).run(id), /EKB:IMMUTABLE/);
  updateEntry(db, id, { title: 'Updated title' });
  assert.equal(db.prepare('SELECT reason FROM revisions WHERE entry_id = ? AND revision = 2').get(id)!.reason, null);
}));

// Helpers for the integrity tests moved from triggers-approval.test.ts (deleted with migration 003).
type Db = ReturnType<typeof tempDb>['db'];

function cur(db: Db, id: string): { revision: number; content_sha: string; status: string } {
  return db.prepare('SELECT revision, content_sha, status FROM entries WHERE id = ?').get(id) as never;
}

/** Approval for moving id to toStatus at its current revision and content. */
function approveTransition(db: Db, id: string, toStatus: string): number {
  const c = cur(db, id);
  return approve(db, { entryId: id, revision: c.revision, baseSha: c.content_sha, kind: 'transition', toStatus });
}

let refs = 0;
function pendingRisk(db: Db, ext = '{}'): string {
  const id = insertEntry(db, { category: 'risk', ref: `RISK-A${++refs}`, status: 'identified', ext }).id as string;
  updateEntry(db, id, { status: 'under_assessment' });
  updateEntry(db, id, { status: 'pending_acceptance' });
  return id;
}

function acceptedRisk(db: Db, ext = '{}'): string {
  const id = pendingRisk(db, ext);
  updateEntry(db, id, { status: 'accepted' });
  return id;
}

function usedAt(db: Db, approvalId: number): unknown {
  return (db.prepare('SELECT used_at FROM approvals WHERE id = ?').get(approvalId) as { used_at: unknown }).used_at;
}

test('approvals cannot be edited or deleted', () => withDb((db) => {
  const id = pendingRisk(db);
  const a = approveTransition(db, id, 'accepted');
  assert.throws(() => db.prepare("UPDATE approvals SET rationale = 'other' WHERE id = ?").run(a), /EKB:IMMUTABLE/);
  assert.throws(() => db.prepare("UPDATE approvals SET used_at = '2026-12-04T11:00:00.000Z', revision = 9 WHERE id = ?").run(a),
    /EKB:IMMUTABLE/);
  assert.throws(() => db.prepare('DELETE FROM approvals WHERE id = ?').run(a), /EKB:IMMUTABLE/);
  assert.throws(() => db.prepare(`INSERT OR REPLACE INTO approvals (id, entry_id, revision, base_sha, kind, decision,
    approver, rationale, approved_at) SELECT id, entry_id, revision, base_sha, kind, 'reject', approver, rationale,
    approved_at FROM approvals WHERE id = ?`).run(a), /EKB:IMMUTABLE/);
  // Since migration 003 no trigger consumes an approval: the row stays as it was written.
  updateEntry(db, id, { status: 'accepted' });
  assert.equal(usedAt(db, a), null);
  // Approvals are history (T2a): even the old one-time consumption stamp is refused on an unhardened connection.
  assert.throws(() => db.prepare("UPDATE approvals SET used_at = '2026-12-04T11:00:00.000Z' WHERE id = ?").run(a),
    /EKB:IMMUTABLE/);
  assert.equal(usedAt(db, a), null);
}));

test('raw connection cannot update entries', () => {
  const sb = sandbox();
  let db: DatabaseSync | undefined;
  let raw: DatabaseSync | undefined;
  try {
    const dir = sb.mkdir('proj');
    sb.gitInit(dir);
    initProject(dir, { name: 'raw', db: 'profile' });
    const loc = findProject(dir)!;
    db = openProjectDb(loc);
    const id = insertEntry(db).id as string;
    db.close();
    db = undefined;
    raw = new DatabaseSync(loc.dbPath);
    assert.throws(() => raw!.prepare("UPDATE entries SET title = 'Raw title', revision = revision + 1 WHERE id = ?").run(id),
      /no such function: ekb_content_sha/);
  } finally {
    raw?.close();
    db?.close();
    sb.cleanup();
  }
});

test('ext with duplicate or escaped-duplicate keys is refused (P1-P4)', () => withDb((db) => {
  const pc = insertEntry(db, { category: 'test_precondition', ref: 'PC-DUP', status: 'proposed',
    ext: '{"blocking":true,"check":"c"}' }).id as string;
  for (const ext of [
    '{"blocking":true,"check":"c","blocking":false}',
    '{"blocking":true,"check":"c","check":"evil"}',
    '{"blocking":true,"check":"c","\u0062locking":false}',
    '{"blocking":true,"check":"c","nested":{"k":1,"k":2}}',
  ]) assert.throws(() => updateEntry(db, pc, { ext }), /EKB:INVALID_JSON/, ext);
  const risk = acceptedRisk(db, '{"scope":"a"}');
  assert.throws(() => updateEntry(db, risk, { ext: '{"scope":"a","scope":"everything"}' }), /EKB:INVALID_JSON/);
  assert.throws(() => insertEntry(db, { ext: '{"a":1,"a":2}' }), /EKB:INVALID_JSON/);
  const nested = '{"scope":{"a":1,"b":[1,2,{"x":1},{"x":2}],"c":{"x":2}},"items":[{"k":1},{"k":2}],"x":[[1],[2]]}';
  updateEntry(db, insertEntry(db, { ext: nested }).id as string, { ext: nested.replace('"a":1', '"a":3') });
}));
