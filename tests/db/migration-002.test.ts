import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { migrate } from '../../src/db/migrate.ts';
import { openDb } from '../../src/db/open.ts';
import { nowIso } from '../../src/db/time.ts';
import { approve, insertEntry, shaWith, updateEntry } from '../fixture.ts';
import { databaseAt, sandbox, tempDb } from '../helpers.ts';

type Db = ReturnType<typeof tempDb>['db'];
const E = '2099-01-01T00:00:00.000Z';

function withDb(fn: (db: Db) => void): void {
  const t = tempDb();
  try { fn(t.db); } finally { t.cleanup(); }
}

function cur(db: Db, id: string): { revision: number; content_sha: string; status: string; epistemic: string } {
  return db.prepare('SELECT revision, content_sha, status, epistemic FROM entries WHERE id = ?').get(id) as never;
}

const usedAt = (db: Db, approvalId: number) =>
  (db.prepare('SELECT used_at FROM approvals WHERE id = ?').get(approvalId) as { used_at: string | null }).used_at;

function approveTransition(db: Db, id: string, toStatus: string): number {
  const c = cur(db, id);
  return approve(db, { entryId: id, revision: c.revision, baseSha: c.content_sha, kind: 'transition', toStatus });
}

/** A known issue walked to resolved. */
function resolvedIssue(db: Db, ref: string): string {
  const id = insertEntry(db, { ref, status: 'open' }).id as string;
  for (const s of ['investigating', 'confirmed', 'in_progress', 'resolved']) updateEntry(db, id, { status: s });
  return id;
}

const ev = (...items: Record<string, unknown>[]) => JSON.stringify(items);
const vpass = (ref: string) => ({ kind: 'verification', ref, result: 'pass' });
const vfail = (ref: string) => ({ kind: 'verification', ref, result: 'fail' });

test('002 adds approvals.authorized_until and approvals stay write-once', () => withDb((db) => {
  const cols = db.prepare('PRAGMA table_info(approvals)').all().map((c) => c.name);
  assert.ok(cols.includes('authorized_until'));
  const id = insertEntry(db, { category: 'security_finding', ref: 'SF-W1' }).id as string;
  const a = approveTransition(db, id, 'wont_fix');
  assert.throws(() => db.prepare('UPDATE approvals SET authorized_until = ? WHERE id = ?').run(E, a), /EKB:IMMUTABLE/);
  updateEntry(db, id, { status: 'wont_fix' });
}));

test('002 copies the acceptance expiry of used acceptance approvals', () => {
  const sb = sandbox();
  try {
    const file = path.join(sb.mkdir('db'), 'ekb.db');
    databaseAt(1, file, 'p-v1', 'v1');
    const db = openDb(file);
    try {
      // Schema 1 has no authorized_until, so the fixture's approve() cannot be used here.
      const approveV1 = (id: string, kind: string, toStatus: string | null, resultSha: string | null): number => {
        const c = cur(db, id);
        return Number(db.prepare(`INSERT INTO approvals (entry_id, revision, base_sha, result_sha, kind, to_status, decision,
            approver, rationale, expires_at, approved_at) VALUES (?, ?, ?, ?, ?, ?, 'approve', 'owner', 'v1', ?, ?)`)
          .run(id, c.revision, c.content_sha, resultSha, kind, toStatus, E, nowIso()).lastInsertRowid);
      };
      const risk = insertEntry(db, { category: 'risk', ref: 'RISK-V1', status: 'identified' }).id as string;
      for (const s of ['under_assessment', 'pending_acceptance']) updateEntry(db, risk, { status: s });
      const acceptance = approveV1(risk, 'transition', 'accepted', null);
      updateEntry(db, risk, { status: 'accepted' });
      const ki = insertEntry(db, { ref: 'KI-V1', severity: 'high' }).id as string;
      const edit = approveV1(ki, 'governed_edit', null, shaWith(db, ki, { severity: 'low' }));
      updateEntry(db, ki, { severity: 'low' });
      assert.notEqual(usedAt(db, acceptance), null);
      assert.notEqual(usedAt(db, edit), null);

      assert.deepEqual(migrate(db), { applied: [2, 3] });
      const until = (aid: number) =>
        (db.prepare('SELECT authorized_until FROM approvals WHERE id = ?').get(aid) as { authorized_until: string | null })
          .authorized_until;
      assert.equal(until(acceptance), E);
      assert.equal(until(edit), null);
    } finally { db.close(); }
  } finally { sb.cleanup(); }
});

test('T3f: verified needs the latest verification to be a pass', () => withDb((db) => {
  const bad = resolvedIssue(db, 'KI-F1');
  assert.throws(() => updateEntry(db, bad, { status: 'verified' }), /EKB:EVIDENCE_REQUIRED/);
  updateEntry(db, bad, { evidence: ev({ kind: 'verification', ref: 'r0' }) });
  assert.throws(() => updateEntry(db, bad, { status: 'verified' }), /EKB:EVIDENCE_REQUIRED/);
  updateEntry(db, bad, { evidence: ev({ kind: 'verification', ref: 'r0' }, vpass('r1'), vfail('r2')) });
  assert.throws(() => updateEntry(db, bad, { status: 'verified' }), /EKB:EVIDENCE_REQUIRED/);
  const good = resolvedIssue(db, 'KI-F2');
  updateEntry(db, good, { evidence: ev(vfail('r1'), vpass('r2')) });
  updateEntry(db, good, { status: 'verified' });

  const badE = insertEntry(db).id as string;
  updateEntry(db, badE, { evidence: ev(vpass('r1'), vfail('r2')) });
  assert.throws(() => updateEntry(db, badE, { epistemic: 'verified' }), /EKB:EVIDENCE_REQUIRED/);
  const goodE = insertEntry(db).id as string;
  updateEntry(db, goodE, { evidence: ev(vfail('r1'), vpass('r2')) });
  updateEntry(db, goodE, { epistemic: 'verified' });
}));

test('T3f (ruling T1a): an already-verified issue accepts an appended fail verification', () => withDb((db) => {
  const id = resolvedIssue(db, 'KI-T1A');
  updateEntry(db, id, { status: 'verified', evidence: ev(vpass('r1')) });
  updateEntry(db, id, { evidence: ev(vpass('r1'), vfail('r2')) });
  assert.equal(cur(db, id).status, 'verified');
}));

test('T3f: recorded verification evidence cannot be changed or removed', () => withDb((db) => {
  const note = (ref: string) => ({ kind: 'note', ref });
  const id = insertEntry(db).id as string;
  updateEntry(db, id, { evidence: ev(note('n1'), vpass('r1'), note('n2')) });
  const IM = /EKB:IMMUTABLE:recorded verification evidence/;
  assert.throws(() => updateEntry(db, id, { evidence: ev(note('n1'), note('n2')) }), IM);
  assert.throws(() => updateEntry(db, id, { evidence: ev(note('n1'), vfail('r1'), note('n2')) }), IM);
  updateEntry(db, id, { evidence: ev(note('n2'), vpass('r1'), note('n1'), vfail('r2')) });
  updateEntry(db, id, { evidence: ev(vpass('r1'), note('n1'), vfail('r2'), note('n2'), vpass('r3')) });
  assert.throws(() => updateEntry(db, id, { evidence: ev(vfail('r2'), vpass('r1'), vpass('r3')) }), IM);
}));

test('T3f: a new entry cannot carry verification evidence', () => withDb((db) => {
  assert.throws(() => insertEntry(db, { evidence: ev(vpass('r1')) }), /EKB:VALIDATION:a new entry cannot carry verification evidence/);
}));
