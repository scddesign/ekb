import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EkbError } from '../../src/repo/errors.ts';
import { createEntry, createEntryIn, updateEntry, updateEntryIn } from '../../src/repo/entries.ts';
import { listAudit } from '../../src/repo/audit.ts';
import { addLinkIn, listLinks } from '../../src/repo/links.ts';
import { withTx } from '../../src/repo/tx.ts';
import { tempDb } from '../helpers.ts';

const mk = (category = 'known_issue') => ({ category, title: 'A title', summary: 's', actor: 'alice' });
const code = (c: string) => (err: unknown) => err instanceof EkbError && err.code === c;

function withDb(fn: (db: ReturnType<typeof tempDb>['db']) => void): void {
  const t = tempDb();
  try { fn(t.db); } finally { t.cleanup(); }
}

test('createEntry writes one audit row with channel', () => withDb((db) => {
  const a = createEntry(db, { ...mk(), fingerprint: 'fp1' }, 'mcp');
  assert.equal(a.fingerprint, 'fp1');
  const rows = listAudit(db, a.id);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], { at: rows[0]!.at, actor: 'alice', channel: 'mcp', action: 'create',
    detail: { ref: a.ref, revision: 1 } });
  assert.match(rows[0]!.at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  const b = createEntry(db, mk());
  assert.equal(listAudit(db, b.id)[0]!.channel, 'cli');
  assert.equal((db.prepare('SELECT count(*) AS n FROM audit_events').get() as { n: number }).n, 2);
}));

test('updateEntry audits from_status and to_status', () => withDb((db) => {
  const a = createEntry(db, mk());
  updateEntry(db, a.id, 1, { status: 'investigating' }, 'bob', 'triage', 'hook');
  updateEntry(db, a.id, 2, { title: 'Retitled' }, 'carol', 'retitle');
  const rows = listAudit(db, a.id);
  assert.deepEqual(rows.map((r) => [r.actor, r.channel, r.action, r.detail]), [
    ['carol', 'cli', 'update', { ref: a.ref, revision: 3, from_status: 'investigating', to_status: 'investigating' }],
    ['bob', 'hook', 'update', { ref: a.ref, revision: 2, from_status: 'open', to_status: 'investigating' }],
    ['alice', 'cli', 'create', { ref: a.ref, revision: 1 }],
  ]);
  assert.equal(listAudit(db, a.id, 1).length, 1);
}));

test('updateEntry writes verified_at when given', () => withDb((db) => {
  const a = createEntry(db, mk());
  const u = updateEntry(db, a.id, 1, { verifiedAt: '2026-12-04T10:00:00.000Z' }, 'bob', 'checked');
  assert.equal(u.verifiedAt, '2026-12-04T10:00:00.000Z');
}));

test('createEntryIn outside a transaction throws DB_ERROR', () => withDb((db) => {
  assert.throws(() => createEntryIn(db, mk(), 'cli'), (e: unknown) => code('DB_ERROR')(e) && /no transaction/.test((e as Error).message));
  const a = createEntry(db, mk());
  assert.throws(() => updateEntryIn(db, a.id, 1, { title: 'Other' }, 'b', 'r', 'cli'), code('DB_ERROR'));
  assert.throws(() => addLinkIn(db, { fromId: a.id, toGlobalId: 'G', type: 'relates_to', actor: 'a' }, 'cli'), code('DB_ERROR'));
  assert.equal((db.prepare('SELECT count(*) AS n FROM entries').get() as { n: number }).n, 1);
}));

test('addLinkIn to a global id', () => withDb((db) => {
  const a = createEntry(db, mk());
  withTx(db, () => addLinkIn(db, { fromId: a.id, toGlobalId: 'GLOBAL-1', type: 'relates_to', note: 'see', actor: 'alice' }, 'mcp'));
  const row = db.prepare('SELECT to_id, to_global_id FROM relationships WHERE from_id = ?').get(a.id) as Record<string, unknown>;
  assert.equal(row.to_id, null); assert.equal(row.to_global_id, 'GLOBAL-1');
  assert.deepEqual(listLinks(db, a.id), [{ direction: 'out', otherId: null, otherGlobalId: 'GLOBAL-1', type: 'relates_to', note: 'see' }]);
  const audit = listAudit(db, a.id)[0]!;
  assert.equal(audit.action, 'link'); assert.equal(audit.channel, 'mcp');
}));

test('addLinkIn between entries lists both directions and refuses a bad target', () => withDb((db) => {
  const a = createEntry(db, mk()); const b = createEntry(db, mk());
  withTx(db, () => addLinkIn(db, { fromId: a.id, toId: b.id, type: 'blocks', actor: 'x' }, 'cli'));
  assert.deepEqual(listLinks(db, b.id), [{ direction: 'in', otherId: a.id, otherGlobalId: null, type: 'blocks', note: null }]);
  assert.throws(() => withTx(db, () => addLinkIn(db, { fromId: a.id, type: 'blocks', actor: 'x' }, 'cli')), code('VALIDATION'));
  assert.throws(() => withTx(db, () => addLinkIn(db, { fromId: a.id, toId: b.id, toGlobalId: 'G', type: 'blocks', actor: 'x' }, 'cli')), code('VALIDATION'));
}));

test('addLinkIn is idempotent: linking twice gives one row and one audit row (concern 3)', () => withDb((db) => {
  const a = createEntry(db, { category: 'known_issue', title: 'Issue A', summary: 's', actor: 'x' });
  const b = createEntry(db, { category: 'known_issue', title: 'Issue B', summary: 's', actor: 'x' });
  for (let i = 0; i < 2; i++) {
    withTx(db, () => addLinkIn(db, { fromId: a.id, toId: b.id, type: 'blocks', actor: 'x' }, 'cli'));
    withTx(db, () => addLinkIn(db, { fromId: a.id, toGlobalId: 'G-1', type: 'blocks', actor: 'x' }, 'cli'));
  }
  const n = (sql: string) => (db.prepare(sql).get(a.id) as { n: number }).n;
  assert.equal(n('SELECT count(*) AS n FROM relationships WHERE from_id = ?'), 2);
  assert.equal(n("SELECT count(*) AS n FROM audit_events WHERE entry_id = ? AND action = 'link'"), 2);
}));
