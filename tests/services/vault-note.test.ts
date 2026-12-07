import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GENERATED, type NoteFields, parseNote, renderNote, sameEditable, slug } from '../../src/services/vaultNote.ts';

const base = {
  id: '01JEXAMPLE0000000000000000', ref: 'RISK-3', category: 'risk', status: 'accepted', severity: 'high',
  title: 'The title', summary: 'The summary', body: 'The body', tags: '["auth","api, v2"]', ext: '{}', evidence: '[]',
  created_at: '2026-12-01T10:00:00.000Z', updated_at: '2026-12-05T09:00:00.000Z', revision: 5, archived_at: null,
};
const fieldsOf = (r: Record<string, unknown>): NoteFields => ({ title: String(r.title), summary: String(r.summary),
  body: String(r.body), severity: (r.severity ?? null) as NoteFields['severity'], tags: JSON.parse(String(r.tags)) });

test('a note parses back to the text it was rendered from (spec 9.1; Review Focus 4)', () => {
  const rows: Record<string, unknown>[] = [
    base,
    { ...base, body: '' },
    { ...base, summary: '', body: '> quoted' },
    { ...base, summary: 'one\ntwo\n\nthree' },
    { ...base, body: `a\n---\n# Heading\n${GENERATED}\nmore` },
    { ...base, body: 'line one  \r\nline two \r\n', summary: 'x \r\ny' },
    { ...base, tags: JSON.stringify(['a, b', 'say "hi"', 'x']) },
    { ...base, severity: null },
  ];
  for (const row of rows) {
    const p = parseNote(renderNote(row, 'unreviewed', ['- mitigates: global:G-1']));
    assert.ok(p, JSON.stringify(row));
    assert.ok(sameEditable(p, fieldsOf(row)), JSON.stringify(row));
    assert.equal(p.ekbId, base.id);
    assert.equal(p.ref, 'RISK-3');
    assert.equal(p.revision, 5);
    assert.equal(p.status, 'accepted');
  }
});

test('the frontmatter is the spec\'s (spec 9.1)', () => {
  const text = renderNote(base, 'owner-reviewed', ['- mitigates: global:G-1']);
  const lines = text.split('\n');
  assert.equal(lines[0], '---');
  const end = lines.indexOf('---', 1);
  assert.deepEqual(lines.slice(1, end).map((l) => l.split(':')[0]),
    ['id', 'ekb_id', 'type', 'status', 'severity', 'tags', 'created', 'updated', 'revision', 'review']);
  assert.ok(text.includes('tags: ["auth","api, v2"]'));
  assert.ok(text.includes('review: owner-reviewed'));
  assert.ok(text.includes('# RISK-3 The title'));
  assert.ok(renderNote({ ...base, archived_at: '2026-12-06T00:00:00.000Z' }, 'unreviewed', []).includes('review: unreviewed\narchived: 2026-12-06'));
  assert.ok(renderNote({ ...base, summary: '' }, 'unreviewed', []).includes('\n>\n'));
});

test('a note rewritten by Obsidian still parses (Review Focus 1)', () => {
  const text = ['---', 'tags:', '  - auth', '  - "api, v2"', 'id: "RISK-3"', 'revision: 5', 'status: accepted',
    'severity: high', 'ekb_id: 01JEXAMPLE0000000000000000', 'unknown: 1', '---', '', '# RISK-3 The title  ', '',
    '> The summary', '', 'The body', '', GENERATED, '## Details'].join('\r\n');
  const p = parseNote(text)!;
  assert.deepEqual({ ...p }, { title: 'The title', summary: 'The summary', body: 'The body', severity: 'high',
    tags: ['auth', 'api, v2'], ekbId: base.id, ref: 'RISK-3', revision: 5, status: 'accepted', ekbIndex: null });
  assert.deepEqual(parseNote('---\nid: X\ntags: [a, b]\n---\n# X t')!.tags, ['a', 'b']);
});

test('slug gives a Windows-safe name (Review Focus 4)', () => {
  assert.equal(slug('日本語'), 'note');
  assert.equal(slug('CON'), 'con');
  assert.equal(slug('a/b\\c: d?'), 'a-b-c-d');
  assert.ok(slug('word '.repeat(60)).length <= 60);
});

test('text that is not a note is null', () => {
  assert.equal(parseNote('just text'), null);
});
