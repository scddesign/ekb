import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EkbError } from '../../src/repo/errors.ts';
import { createEntry, getEntry, listRevisions, updateEntry } from '../../src/repo/entries.ts';
import { tempDb } from '../helpers.ts';
import { shaWith } from '../fixture.ts';

const mk = (category = 'known_issue', title = 'A title') => ({ category, title, summary: 's', actor: 'a' });
const code = (c: string) => (err: unknown) => err instanceof EkbError && err.code === c;
const fts = (db: import('node:sqlite').DatabaseSync) =>
  db.exec("INSERT INTO entries_fts(entries_fts, rank) VALUES('integrity-check', 1)");

test('create assigns ref, id, initial status and revision 1', () => {
  const t = tempDb(); const t2 = tempDb();
  try {
    const a = createEntry(t.db, mk());
    assert.equal(a.ref, 'KI-1'); assert.equal(a.status, 'open'); assert.equal(a.revision, 1);
    assert.match(a.id, /^[0-9A-HJKMNP-TV-Z]{26}$/);
    assert.equal(createEntry(t.db, mk()).ref, 'KI-2');
    assert.equal(createEntry(t2.db, mk()).ref, 'KI-1');
    assert.equal(getEntry(t.db, 'KI-2')?.id, getEntry(t.db, getEntry(t.db, 'KI-2')!.id)?.id);
    assert.equal(getEntry(t.db, 'nope'), null);
  } finally { t.cleanup(); t2.cleanup(); }
});

test('create rejects an unknown category', () => {
  const t = tempDb();
  try { assert.throws(() => createEntry(t.db, mk('bogus')), code('VALIDATION')); } finally { t.cleanup(); }
});

test('update with the current revision succeeds and writes history', () => {
  const t = tempDb();
  try {
    const a = createEntry(t.db, mk());
    const u = updateEntry(t.db, a.ref, 1, { title: 'New title', ext: { note: 'hello', n: ['x', { y: 'z' }] } }, 'b', 'retitled');
    assert.equal(u.revision, 2); assert.equal(u.extText, 'hello\nx\nz');
    const revs = listRevisions(t.db, a.id);
    assert.deepEqual(revs.map((r) => r.reason), ['created', 'retitled']);
    fts(t.db);
    updateEntry(t.db, a.id, 2, { severity: 'high' }, 'b', 'sev');
    fts(t.db);
  } finally { t.cleanup(); }
});

test('update with a stale revision is refused', () => {
  const t = tempDb();
  try {
    const a = createEntry(t.db, mk());
    updateEntry(t.db, a.id, 1, { title: 'First one' }, 'a', 'r1');
    assert.throws(() => updateEntry(t.db, a.id, 1, { title: 'Second one' }, 'a', 'r2'), code('STALE_REVISION'));
    assert.equal(getEntry(t.db, a.id)!.title, 'First one');
    assert.throws(() => updateEntry(t.db, 'KI-99', 1, {}, 'a', 'r'), code('NOT_FOUND'));
  } finally { t.cleanup(); }
});

test('trigger errors surface as codes', () => {
  const t = tempDb();
  try {
    const r = createEntry(t.db, mk('risk', 'A risk'));
    assert.throws(() => updateEntry(t.db, r.id, 1, { status: 'accepted' }, 'a', 'x'), code('INVALID_TRANSITION'));
    let cur = updateEntry(t.db, r.id, 1, { status: 'under_assessment' }, 'a', 'x');
    cur = updateEntry(t.db, r.id, cur.revision, { status: 'pending_acceptance' }, 'a', 'x');
    assert.equal(updateEntry(t.db, r.id, cur.revision, { status: 'accepted' }, 'a', 'x').status, 'accepted');
    assert.equal(shaWith(t.db, r.id), getEntry(t.db, r.id)!.contentSha);
  } finally { t.cleanup(); }
});

test('tags and components changes bump the revision', () => {
  const t = tempDb();
  try {
    const a = createEntry(t.db, mk());
    const u = updateEntry(t.db, a.id, 1, { tags: ['db'] }, 'a', 'tag');
    assert.equal(u.revision, 2);
    assert.equal(listRevisions(t.db, a.id)[1]!.snapshot.tags, '["db"]');
    assert.equal(updateEntry(t.db, a.id, 2, { components: ['core'] }, 'a', 'c').revision, 3);
    fts(t.db);
  } finally { t.cleanup(); }
});

test('strings that are not well formed are refused', () => {
  const t = tempDb();
  try {
    const lone = '\uD800';
    assert.throws(() => createEntry(t.db, mk('known_issue', `Bad ${lone} title`)), code('VALIDATION'));
    assert.throws(() => createEntry(t.db, { ...mk(), ext: { a: { b: [`x${lone}`] } } }), code('VALIDATION'));
    assert.throws(() => createEntry(t.db, { ...mk(), tags: [lone] }), code('VALIDATION'));
    assert.throws(() => createEntry(t.db, { ...mk(), ext: { [`k${lone}`]: 1 } }), code('VALIDATION'));
    const e = createEntry(t.db, mk());
    assert.throws(() => updateEntry(t.db, e.id, 1, { title: `Bad ${lone} title` }, 'a', 'x'), code('VALIDATION'));
    assert.throws(() => updateEntry(t.db, e.id, 1, { evidence: [{ kind: 'note', ref: lone }] }, 'a', 'x'), code('VALIDATION'));
    assert.throws(() => updateEntry(t.db, e.id, 1, { appliesPaths: [lone] }, 'a', 'x'), code('VALIDATION'));
    assert.equal(getEntry(t.db, e.id)!.revision, 1);
    assert.equal(t.db.prepare('SELECT count(*) AS n FROM entries').get()!.n, 1);
  } finally { t.cleanup(); }
});
