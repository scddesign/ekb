import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tempDb } from '../helpers.ts';
import { insertEntry, updateEntry } from '../fixture.ts';

const count = (db: { prepare(s: string): { get(...a: never[]): unknown } }, q: string) =>
  (db.prepare('SELECT count(*) AS c FROM entries_fts WHERE entries_fts MATCH ?').get(q as never) as { c: number }).c;

test('finds by title, legacy ref, ext text and tags', () => {
  const t = tempDb();
  try {
    insertEntry(t.db, { title: 'Tunnel down', legacy_ref: 'legacy:KI-001', ext_text: 'ECONNREFUSED 127.0.0.1:3307', tags: '["flaky"]' });
    assert.equal(count(t.db, 'tunnel'), 1);
    assert.equal(count(t.db, '"KI-001"'), 1);
    assert.equal(count(t.db, '"ECONNREFUSED 127.0.0.1:3307"'), 1);
    assert.equal(count(t.db, 'flaky'), 1);
  } finally { t.cleanup(); }
});

test('accents are folded', () => {
  const t = tempDb();
  try {
    insertEntry(t.db, { title: 'Café timeout' });
    assert.equal(count(t.db, 'cafe'), 1);
  } finally { t.cleanup(); }
});

test('updates replace the old terms', () => {
  const t = tempDb();
  try {
    const r = insertEntry(t.db, { title: 'Tunnel down' });
    updateEntry(t.db, r.id as string, { title: 'Port closed' });
    assert.equal(count(t.db, 'tunnel'), 0);
    assert.equal(count(t.db, 'port'), 1);
  } finally { t.cleanup(); }
});

test('rebuild and snippet work', () => {
  const t = tempDb();
  try {
    const r = insertEntry(t.db, { title: 'Tunnel down' });
    updateEntry(t.db, r.id as string, { title: 'Port closed' });
    t.db.exec("INSERT INTO entries_fts(entries_fts) VALUES('rebuild')");
    assert.equal(count(t.db, 'port'), 1);
    const s = t.db.prepare("SELECT snippet(entries_fts, 2, '[', ']', '...', 5) AS s FROM entries_fts WHERE entries_fts MATCH 'port'").get() as { s: string };
    assert.match(s.s, /\[Port\]/);
  } finally { t.cleanup(); }
});

test('integrity check passes', () => {
  const t = tempDb();
  try {
    insertEntry(t.db, { title: 'Tunnel down' });
    t.db.exec("INSERT INTO entries_fts(entries_fts, rank) VALUES('integrity-check', 1)");
  } finally { t.cleanup(); }
});
