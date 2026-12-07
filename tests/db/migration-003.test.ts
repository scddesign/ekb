import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { migrate, schemaVersion } from '../../src/db/migrate.ts';
import { openDb, openGlobalDb } from '../../src/db/open.ts';
import { nowIso } from '../../src/db/time.ts';
import { approve, insertEntry, shaWith, updateEntry } from '../fixture.ts';
import { databaseAt, sandbox, tempDb } from '../helpers.ts';

type Db = ReturnType<typeof tempDb>['db'];
const E = '2099-01-01T00:00:00.000Z';
const TS = '2026-12-05T11:00:00.000Z';
const REVIEW_COLUMNS = ['review_required', 'reviewed_revision', 'reviewed_by', 'reviewed_at', 'review_note'];

function withDb(fn: (db: Db) => void): void {
  const t = tempDb();
  try { fn(t.db); } finally { t.cleanup(); }
}

type Row = { revision: number; content_sha: string; status: string; review_required: number; reviewed_revision: number | null;
  reviewed_by: string | null; reviewed_at: string | null; review_note: string | null; review_due: string | null };
const row = (db: Db, id: string): Row => ({ ...db.prepare('SELECT * FROM entries WHERE id = ?').get(id) }) as never;
const flag = (db: Db, id: string): number => row(db, id).review_required;

function approveFor(db: Db, id: string, a: { kind: 'transition' | 'governed_edit'; toStatus?: string;
  patch?: Record<string, unknown>; authorizedUntil?: string; scope?: unknown }): number {
  const c = row(db, id);
  return approve(db, { entryId: id, revision: c.revision, baseSha: c.content_sha, kind: a.kind, toStatus: a.toStatus,
    ...(a.patch ? { resultSha: shaWith(db, id, a.patch) } : {}),
    ...(a.authorizedUntil ? { authorizedUntil: a.authorizedUntil } : {}), ...(a.scope ? { scope: a.scope } : {}) });
}

const walk = (db: Db, id: string, statuses: string[]) => { for (const status of statuses) updateEntry(db, id, { status }); };
const pass = JSON.stringify([{ kind: 'verification', ref: 'run-1', result: 'pass' }]);
const approvedAt = (db: Db, aid: number) =>
  (db.prepare('SELECT approved_at FROM approvals WHERE id = ?').get(aid) as { approved_at: string }).approved_at;
const stamp = (db: Db, id: string, by: 'agent' | 'owner') =>
  db.prepare('UPDATE entries SET reviewed_revision = revision, reviewed_by = ?, reviewed_at = ? WHERE id = ?').run(by, TS, id);

/** Owner-reviews the entry at its current revision, the unflagged start for an entry flagged on creation or by G6. */
function ownerReviewed(db: Db, id: string): void {
  stamp(db, id, 'owner');
  const r = row(db, id);
  assert.deepEqual([r.reviewed_revision, r.reviewed_by], [r.revision, 'owner']);
}

test('003 upgrades a version-2 database holding approved and frozen entries (design)', () => {
  const sb = sandbox();
  try {
    const file = path.join(sb.mkdir('db'), 'ekb.db');
    databaseAt(2, file, 'p-v2', 'v2');
    const db = openDb(file);
    try {
      assert.equal(schemaVersion(db), 2);
      // L: a lesson made approved through a consumed governed_edit approval.
      const L = insertEntry(db, { category: 'lesson', ref: 'LL-M1', status: 'proposed' }).id as string;
      const aL = approveFor(db, L, { kind: 'governed_edit', patch: {} });
      updateEntry(db, L, { epistemic: 'approved' });
      // R: a risk accepted through a consumed transition approval with authorized_until E and a scope.
      const scope = { components: ['api'] };
      const R = insertEntry(db, { category: 'risk', ref: 'RISK-M1', status: 'identified', ext: JSON.stringify({ scope }) })
        .id as string;
      walk(db, R, ['under_assessment', 'pending_acceptance']);
      const aR = approveFor(db, R, { kind: 'transition', toStatus: 'accepted', authorizedUntil: E, scope });
      updateEntry(db, R, { status: 'accepted' });
      assert.equal(row(db, R).review_due, null);
      // R2: a risk pending acceptance, no approval.
      const R2 = insertEntry(db, { category: 'risk', ref: 'RISK-M2', status: 'identified' }).id as string;
      walk(db, R2, ['under_assessment', 'pending_acceptance']);
      // P: an active blocking precondition with a script check and an unused approval bound to its current revision.
      const P = insertEntry(db, { category: 'test_precondition', ref: 'PC-M1', status: 'proposed',
        ext: JSON.stringify({ blocking: true, check: { type: 'script', command: 'true' } }) }).id as string;
      walk(db, P, ['verified', 'active']);
      const aP = approveFor(db, P, { kind: 'transition', toStatus: 'active' });
      // SF: an open security finding carrying the one reject row (T2c); K: an open known issue.
      const SF = insertEntry(db, { category: 'security_finding', ref: 'SF-M1' }).id as string;
      const K = insertEntry(db, { ref: 'KI-M1' }).id as string;
      db.prepare(`INSERT INTO approvals (entry_id, revision, base_sha, kind, to_status, decision, approver, rationale, approved_at)
          VALUES (?, 1, ?, 'transition', 'wont_fix', 'reject', 'owner', 'no', ?)`).run(SF, row(db, SF).content_sha, nowIso());

      const approvals = () => db.prepare('SELECT * FROM approvals ORDER BY id').all();
      const revisions = () => db.prepare('SELECT * FROM revisions ORDER BY entry_id, revision').all();
      const approvalsBefore = approvals();
      const revisionsBefore = revisions();

      assert.deepEqual(migrate(db), { applied: [3] });
      assert.equal(schemaVersion(db), 3);
      assert.deepEqual(approvals(), approvalsBefore);
      assert.deepEqual(revisions(), revisionsBefore);
      assert.deepEqual(db.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger'
          AND name IN ('trg_entries_bu_approval', 'trg_entries_au_approval')`).all(), []);

      for (const id of [L, R, R2, P, SF]) assert.equal(flag(db, id), 1, id);
      assert.equal(flag(db, K), 0);
      for (const [id, aid] of [[L, aL], [R, aR], [P, aP]] as const) {
        const r = row(db, id);
        assert.equal(r.reviewed_revision, r.revision, id);
        assert.equal(r.reviewed_by, 'owner');
        assert.equal(r.reviewed_at, approvedAt(db, aid));
        assert.equal(r.review_note, `migrated from approval ${aid}`);
      }
      for (const id of [R2, SF, K]) {
        const r = row(db, id);
        assert.deepEqual([r.reviewed_revision, r.reviewed_by, r.reviewed_at, r.review_note], [null, null, null, null], id);
      }

      // Ruling 4: the acceptance expiry moves to review_due, with one migration audit row.
      assert.equal(row(db, R).review_due, E);
      const audit = db.prepare("SELECT actor, entry_id, action, detail FROM audit_events WHERE channel = 'migration'").all();
      assert.deepEqual(audit.map((a) => ({ ...a, detail: JSON.parse(String(a.detail)) })), [{ actor: 'migration-003', entry_id: R,
        action: 'migrate', detail: { ref: 'RISK-M1', review_due_from: null, review_due_to: E } }]);

      // The freeze is gone.
      const rev = row(db, L).revision;
      updateEntry(db, L, { title: 'A retitled lesson' });
      updateEntry(db, R, { ext: JSON.stringify({ scope: { components: ['api', 'web'] } }) });
      updateEntry(db, R2, { status: 'accepted' });
      assert.equal(row(db, R2).status, 'accepted');
      assert.deepEqual(approvals(), approvalsBefore);
      assert.equal(row(db, L).revision, rev + 1);
      assert.notEqual(row(db, L).reviewed_revision, row(db, L).revision);
      // Revision snapshots still record every update.
      assert.equal(db.prepare('SELECT count(*) AS n FROM revisions WHERE entry_id = ? AND revision = ?').get(L, rev + 1)!.n, 1);

      // The integrity rules still hold.
      const k = row(db, K);
      assert.throws(() => updateEntry(db, K, { title: 'Skipped revision', revision: k.revision + 2 }), /EKB:REVISION/);
      assert.throws(() => updateEntry(db, K, { status: 'nonsense' }), /EKB:INVALID_TRANSITION/);
      assert.throws(() => db.prepare('DELETE FROM entries WHERE id = ?').run(K), /EKB:IMMUTABLE/);
      assert.throws(() => updateEntry(db, K, { ref: 'KI-OTHER' }), /EKB:IMMUTABLE:ref cannot change/);
      assert.throws(() => db.prepare("UPDATE entries SET title = 'Raw title', revision = revision + 1 WHERE id = ?").run(K),
        /EKB:CONTENT_SHA/);
      assert.throws(() => updateEntry(db, K, { ext: '{"a":1,"a":2}' }), /EKB:INVALID_JSON/);
      walk(db, K, ['investigating', 'confirmed', 'in_progress', 'resolved']);
      assert.throws(() => updateEntry(db, K, { status: 'verified' }), /EKB:EVIDENCE_REQUIRED/);
      updateEntry(db, K, { status: 'verified', evidence: pass });
      assert.throws(() => updateEntry(db, K, { evidence: '[]' }), /EKB:IMMUTABLE:recorded verification evidence/);
    } finally { db.close(); }
  } finally { sb.cleanup(); }
});

test('a review stamp makes no revision (ruling 6)', () => withDb((db) => {
  const id = insertEntry(db).id as string;
  const revs = () => db.prepare('SELECT count(*) AS n FROM revisions WHERE entry_id = ?').get(id)!.n;
  const before = [row(db, id).revision, revs()];
  stamp(db, id, 'agent');
  const r = row(db, id);
  assert.deepEqual([r.revision, revs()], before);
  assert.deepEqual([r.reviewed_revision, r.reviewed_by, r.reviewed_at], [r.revision, 'agent', TS]);
}));

test('every other column still needs the revision bump', () => withDb((db) => {
  const id = insertEntry(db).id as string;
  const cols = db.prepare('PRAGMA table_info(entries)').all().map((c) => String(c.name));
  for (const c of REVIEW_COLUMNS) assert.ok(cols.includes(c), c);
  const others = cols.filter((c) => !REVIEW_COLUMNS.includes(c));
  assert.equal(others.length, 32);
  for (const c of others) {
    assert.throws(() => db.prepare(`UPDATE entries SET ${c} = ${c} WHERE id = ?`).run(id), /EKB:REVISION/, c);
  }
}));

test('the flag stays on (design)', () => withDb((db) => {
  const id = insertEntry(db, { category: 'security_finding', ref: 'SF-ON' }).id as string;
  assert.equal(flag(db, id), 1);
  assert.throws(() => db.prepare('UPDATE entries SET review_required = 0 WHERE id = ?').run(id), /EKB:IMMUTABLE/);
  assert.equal(flag(db, id), 1);
}));

test('creating a risk or a security finding flags it (design)', () => withDb((db) => {
  assert.equal(flag(db, insertEntry(db, { category: 'risk', ref: 'RISK-C1', status: 'identified' }).id as string), 1);
  assert.equal(flag(db, insertEntry(db, { category: 'security_finding', ref: 'SF-C1' }).id as string), 1);
  assert.equal(flag(db, insertEntry(db, { ref: 'KI-C1' }).id as string), 0);
}));

test('every change that needed approval at version 2 now succeeds and flags (ruling 1)', () => withDb((db) => {
  const rows: [string, () => string][] = [
    ['G1 always: issue to wont_fix', () => {
      const id = insertEntry(db, { category: 'open_issue', ref: 'OI-G1' }).id as string;
      updateEntry(db, id, { status: 'wont_fix' });
      return id;
    }],
    ['G1 always: security finding verified -> closed', () => {
      const id = insertEntry(db, { category: 'security_finding', ref: 'SF-G1' }).id as string;
      walk(db, id, ['investigating', 'confirmed', 'in_progress', 'resolved']);
      updateEntry(db, id, { status: 'verified', evidence: pass });
      ownerReviewed(db, id);
      updateEntry(db, id, { status: 'closed' });
      return id;
    }],
    ['G1 always: risk pending_acceptance -> accepted', () => {
      const id = insertEntry(db, { category: 'risk', ref: 'RISK-G1a', status: 'identified' }).id as string;
      walk(db, id, ['under_assessment', 'pending_acceptance']);
      ownerReviewed(db, id);
      updateEntry(db, id, { status: 'accepted' });
      return id;
    }],
    ['G1 always: risk accepted -> closed', () => {
      const id = insertEntry(db, { category: 'risk', ref: 'RISK-G1c', status: 'identified' }).id as string;
      walk(db, id, ['under_assessment', 'pending_acceptance', 'accepted']);
      ownerReviewed(db, id);
      updateEntry(db, id, { status: 'closed' });
      return id;
    }],
    ['G1 always: risk mitigated -> closed', () => {
      const id = insertEntry(db, { category: 'risk', ref: 'RISK-G1b', status: 'identified' }).id as string;
      walk(db, id, ['under_assessment', 'mitigation_planned', 'mitigated']);
      ownerReviewed(db, id);
      updateEntry(db, id, { status: 'closed' });
      return id;
    }],
    ['G1 if_blocking: blocking standard active -> deprecated', () => {
      const id = insertEntry(db, { category: 'standard', ref: 'STD-G1', status: 'proposed', ext: '{"blocking":true}' })
        .id as string;
      walk(db, id, ['verified', 'active']);
      assert.equal(flag(db, id), 0);
      updateEntry(db, id, { status: 'deprecated' });
      return id;
    }],
    ['G1 if_accepted: decision accepted -> superseded', () => {
      const id = insertEntry(db, { category: 'decision', ref: 'ADR-G1', status: 'proposed' }).id as string;
      updateEntry(db, id, { status: 'accepted' });
      assert.equal(flag(db, id), 0);
      updateEntry(db, id, { status: 'superseded' });
      return id;
    }],
    ['G2 severity lowered', () => {
      const id = insertEntry(db, { ref: 'KI-G2', severity: 'high' }).id as string;
      updateEntry(db, id, { severity: 'medium' });
      return id;
    }],
    ['G3 blocking precondition check changed', () => {
      const id = insertEntry(db, { category: 'test_precondition', ref: 'PC-G3', status: 'proposed',
        ext: '{"blocking":true,"check":"db reachable"}' }).id as string;
      updateEntry(db, id, { ext: '{"blocking":true,"check":"anything"}' });
      return id;
    }],
    ['G5 accepted decision archived', () => {
      const id = insertEntry(db, { category: 'decision', ref: 'ADR-G5', status: 'proposed' }).id as string;
      updateEntry(db, id, { status: 'accepted' });
      updateEntry(db, id, { archived_at: TS });
      return id;
    }],
    ['G6 epistemic approved', () => {
      const id = insertEntry(db, { ref: 'KI-G6' }).id as string;
      updateEntry(db, id, { epistemic: 'approved' });
      return id;
    }],
    ['G7 blocking cleared on a standard', () => {
      const id = insertEntry(db, { category: 'standard', ref: 'STD-G7', status: 'proposed', ext: '{"blocking":true}' })
        .id as string;
      updateEntry(db, id, { ext: '{"blocking":false}' });
      return id;
    }],
    ['G8 open issue archived', () => {
      const id = insertEntry(db, { category: 'open_issue', ref: 'OI-G8' }).id as string;
      updateEntry(db, id, { archived_at: TS });
      return id;
    }],
    ['G8 on the resulting state: an archived closed issue reopened (T2d)', () => {
      const id = insertEntry(db, { ref: 'KI-G8' }).id as string;
      walk(db, id, ['investigating', 'confirmed', 'in_progress', 'resolved']);
      updateEntry(db, id, { status: 'verified', evidence: pass });
      updateEntry(db, id, { status: 'closed' });
      updateEntry(db, id, { archived_at: TS });
      assert.equal(flag(db, id), 0);
      updateEntry(db, id, { status: 'reopened' });
      return id;
    }],
    ['G9 approved entry title changed', () => {
      const id = insertEntry(db, { category: 'lesson', ref: 'LL-G9', status: 'proposed' }).id as string;
      updateEntry(db, id, { epistemic: 'approved' });
      ownerReviewed(db, id);
      updateEntry(db, id, { title: 'A changed title' });
      return id;
    }],
  ];
  // Each row ends flagged and needing attention: review_required = 1 and not owner-reviewed at the new revision.
  for (const [name, change] of rows) {
    const r = row(db, change());
    assert.equal(r.review_required, 1, name);
    assert.notEqual(r.reviewed_revision, r.revision, name);
  }
}));

test('ordinary changes do not flag', () => withDb((db) => {
  const rows: [string, () => string][] = [
    ['open -> investigating', () => {
      const id = insertEntry(db, { ref: 'KI-O1' }).id as string;
      updateEntry(db, id, { status: 'investigating' });
      return id;
    }],
    ['known issue retitled', () => {
      const id = insertEntry(db, { ref: 'KI-O2' }).id as string;
      updateEntry(db, id, { title: 'Another title' });
      return id;
    }],
    ['non-blocking lesson deprecated', () => {
      const id = insertEntry(db, { category: 'lesson', ref: 'LL-O1', status: 'proposed' }).id as string;
      walk(db, id, ['verified', 'active', 'deprecated']);
      return id;
    }],
    ['closed known issue archived', () => {
      const id = insertEntry(db, { ref: 'KI-O3' }).id as string;
      walk(db, id, ['investigating', 'confirmed', 'in_progress', 'resolved']);
      updateEntry(db, id, { status: 'verified', evidence: pass });
      updateEntry(db, id, { status: 'closed' });
      updateEntry(db, id, { archived_at: TS });
      return id;
    }],
    ['debt clears blocking (no if_blocking transition, T2d)', () => {
      const id = insertEntry(db, { category: 'debt', ref: 'TD-O1', ext: '{"blocking":true}' }).id as string;
      updateEntry(db, id, { ext: '{"blocking":false}' });
      return id;
    }],
  ];
  for (const [name, change] of rows) assert.equal(flag(db, change()), 0, name);
}));

test('a change to an owner-reviewed entry flags it (design)', () => withDb((db) => {
  const owner = insertEntry(db, { ref: 'KI-R1' }).id as string;
  stamp(db, owner, 'owner');
  assert.equal(flag(db, owner), 0);
  updateEntry(db, owner, { title: 'Retitled after review' });
  assert.equal(flag(db, owner), 1);
  const agent = insertEntry(db, { ref: 'KI-R2' }).id as string;
  stamp(db, agent, 'agent');
  updateEntry(db, agent, { title: 'Retitled after review' });
  assert.equal(flag(db, agent), 0);
}));

test('a script check on an active precondition flags it (design)', () => withDb((db) => {
  const script = '{"check":{"type":"script","command":"true"}}';
  const file = '{"check":{"type":"file_exists","path":"a"}}';
  const activated = insertEntry(db, { category: 'test_precondition', ref: 'PC-S1', status: 'proposed', ext: script })
    .id as string;
  updateEntry(db, activated, { status: 'verified' });
  assert.equal(flag(db, activated), 0);
  updateEntry(db, activated, { status: 'active' });
  assert.equal(flag(db, activated), 1);

  const edited = insertEntry(db, { category: 'test_precondition', ref: 'PC-S2', status: 'proposed', ext: file })
    .id as string;
  walk(db, edited, ['verified', 'active']);
  assert.equal(flag(db, edited), 0, 'activation with a file_exists check');
  updateEntry(db, edited, { ext: script });
  assert.equal(flag(db, edited), 1);
}));

test('a global blocking precondition flags (was FR-c)', () => {
  const blocking = (db: Db, prefix: string): [number, number] => {
    const created = insertEntry(db, { category: 'test_precondition', ref: `${prefix}-1`, status: 'proposed',
      ext: '{"blocking":true}' }).id as string;
    const edited = insertEntry(db, { category: 'test_precondition', ref: `${prefix}-2`, status: 'proposed',
      ext: '{"blocking":false}' }).id as string;
    updateEntry(db, edited, { ext: '{"blocking":true}' });
    return [flag(db, created), flag(db, edited)];
  };
  const sb = sandbox();
  try {
    const g = openGlobalDb();
    try { assert.deepEqual(blocking(g, 'PC-GL'), [1, 1]); } finally { g.close(); }
  } finally { sb.cleanup(); }
  withDb((db) => assert.deepEqual(blocking(db, 'PC-PR'), [0, 0]));
});
