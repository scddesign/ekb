import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDb } from '../../src/db/open.ts';
import { EkbError, mapSqliteError } from '../../src/repo/errors.ts';
import { createEntry, updateEntry } from '../../src/repo/entries.ts';
import { withTx } from '../../src/repo/tx.ts';
import { tempDb } from '../helpers.ts';

const code = (c: string) => (err: unknown) => err instanceof EkbError && err.code === c;

test('rollback after a trigger abort leaves no open transaction', () => {
  const t = tempDb();
  try {
    const e = createEntry(t.db, { category: 'risk', title: 'A risk', summary: 's', actor: 'a' });
    assert.throws(() => updateEntry(t.db, e.id, 1, { status: 'accepted' }, 'a', 'x'),
      (err: unknown) => err instanceof EkbError && err.code === 'INVALID_TRANSITION');
    assert.equal(t.db.isTransaction, false);
    assert.equal(createEntry(t.db, { category: 'risk', title: 'Another', summary: 's', actor: 'a' }).ref, 'RISK-2');
  } finally { t.cleanup(); }
});

test('BUSY is retried and then surfaced', () => {
  const t = tempDb();
  const file = (t.db.prepare('PRAGMA database_list').get() as { file: string }).file;
  const holder = openDb(file);
  try {
    t.db.exec('PRAGMA busy_timeout = 100');
    holder.exec('BEGIN IMMEDIATE');
    const start = Date.now();
    assert.throws(() => withTx(t.db, () => 1, { retries: 1 }),
      (err: unknown) => err instanceof EkbError && err.code === 'BUSY');
    assert.ok(Date.now() - start < 3000, 'took under 3 s');
    holder.exec('COMMIT');
    assert.equal(withTx(t.db, () => 1, { retries: 1 }), 1);
  } finally { holder.close(); t.cleanup(); }
});

test('foreign key failures map to VALIDATION', () => {
  assert.equal(mapSqliteError(new Error('FOREIGN KEY constraint failed')).code, 'VALIDATION');
});

test('withTx inside an open transaction throws NESTED_TX and leaves the outer one intact', () => {
  const t = tempDb();
  try {
    t.db.exec('BEGIN IMMEDIATE');
    t.db.prepare("INSERT INTO audit_events (at, actor, channel, action) VALUES ('2026-12-04T10:00:00.000Z','a','cli','outer')").run();
    let ran = false;
    assert.throws(() => withTx(t.db, () => { ran = true; }), code('NESTED_TX'));
    assert.equal(ran, false);
    assert.equal(t.db.isTransaction, true);
    t.db.exec('COMMIT');
    assert.equal(t.db.prepare("SELECT count(*) AS n FROM audit_events WHERE action = 'outer'").get()!.n, 1);
  } finally { t.cleanup(); }
});
