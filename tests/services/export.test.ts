import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openGlobalDb, openProjectDb } from '../../src/db/open.ts';
import { initProject, type ProjectLocation } from '../../src/project/discover.ts';
import { withContext } from '../../src/services/context.ts';
import { exportJson, exportVault } from '../../src/services/export.ts';
import { cli, fakeIo } from '../cli/helpers.ts';
import { insertEntry, updateEntry } from '../fixture.ts';
import { sandbox } from '../helpers.ts';

type Sb = ReturnType<typeof sandbox>;

async function inSandbox(fn: (sb: Sb) => Promise<void> | void): Promise<void> {
  const sb = sandbox();
  try { await fn(sb); } finally { sb.cleanup(); }
}

/** A project with a rich entry, one titled as a path escape and an archived one (refs depend on test order). */
function project(sb: Sb): { loc: ProjectLocation; refs: string[] } {
  const root = sb.mkdir('proj');
  sb.gitInit(root);
  const loc = initProject(root, { name: 'ex', db: 'local' });
  const db = openProjectDb(loc);
  const refs: string[] = [];
  try {
    const a = insertEntry(db, { title: 'Crash on save', summary: 'Saving crashes', body: 'Open the file then save.',
      ext: JSON.stringify({ symptom: 'white screen', counts: { n: 2 } }),
      evidence: JSON.stringify([{ kind: 'note', summary: 'seen in the field' }]) });
    const b = insertEntry(db, { title: '../../escape' });
    const c = insertEntry(db, { archived_at: '2026-12-05T10:00:00.000Z' });
    refs.push(String(a.ref), String(b.ref), String(c.ref));
    db.prepare("INSERT INTO relationships (from_id, to_id, type, created_at, created_by) VALUES (?, ?, 'relates_to', '2026-12-05T10:00:00.000Z', 't')")
      .run(a.id as string, b.id as string);
  } finally { db.close(); }
  return { loc, refs };
}

const rows = (file: string, sql: string): unknown[] => {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return JSON.parse(JSON.stringify(db.prepare(sql).all())) as unknown[]; } finally { db.close(); }
};

test('JSON export is lossless, revisions included (spec 13)', () => inSandbox((sb) => {
  const { loc } = project(sb);
  const before = (t: string) => rows(loc.dbPath, `SELECT * FROM ${t} ORDER BY rowid`);
  const expected = Object.fromEntries(['entries', 'revisions', 'relationships', 'approvals', 'components', 'workflow_runs']
    .map((t) => [t, before(t)]));
  const out = sb.mkdir('out');
  const r = withContext(loc.root, 'cli', (ctx) => exportJson(ctx, 'project', out, new Date('2026-12-05T10:00:00.000Z')));
  assert.equal(r.entries, 3);
  assert.equal(r.revisions, 3);
  assert.equal(path.basename(r.file), `ekb-${loc.marker.id}-20261205T100000000Z.json`);
  const doc = JSON.parse(fs.readFileSync(r.file, 'utf8'));
  assert.equal(doc.format, 'ekb-export');
  assert.equal(doc.version, 1);
  for (const [t, want] of Object.entries(expected)) assert.deepEqual(doc.tables[t], want, t);
  const audited = before('audit_events').slice(0, -1);
  assert.deepEqual(doc.tables.audit_events, audited);
  assert.equal(typeof doc.schema_version, 'number');
}));

const names = (dir: string, cat = 'known_issue'): string[] => fs.readdirSync(path.join(dir, cat)).filter((n) => n !== '_index.md').sort();
const exportMd = (loc: ProjectLocation, out: string, at?: Date) => withContext(loc.root, 'cli', (ctx) => exportVault(ctx, 'project', out, at));

test('the vault holds a note per record, an index per category, the map and the lossless copy (spec 9.1)', () => inSandbox((sb) => {
  const { loc, refs: [k1, k2, k3] } = project(sb) as { loc: ProjectLocation; refs: [string, string, string] };
  const out = path.join(sb.mkdir('holder'), 'vault');
  const r = exportMd(loc, out);
  assert.equal(r.notes, 3);
  assert.deepEqual(r.kept, []);
  const files = names(out);
  assert.deepEqual(files, [`${k1}-crash-on-save.md`, `${k2}-escape.md`, `${k3}-a-title.md`].sort());
  const note = (ref: string) => fs.readFileSync(path.join(out, 'known_issue', files.find((f) => f.startsWith(`${ref}-`))!), 'utf8');
  for (const s of [`# ${k1} Crash on save`, 'status: open', '> Saving crashes', 'Open the file then save.', 'white screen',
    'seen in the field', '"n": 2', `relates_to: [[${k2}-escape|${k2} ../../escape]]`]) assert.ok(note(k1).includes(s), s);
  assert.ok(note(k2).includes(`relates_to (in): [[${k1}-crash-on-save|`));
  assert.ok(/\narchived: 2026-12-05T10:00:00.000Z/.test(note(k3)));
  const index = fs.readFileSync(path.join(out, 'known_issue', '_index.md'), 'utf8');
  assert.ok(index.includes('ekb_index: known_issue'));
  for (const ref of [k1, k2, k3]) assert.equal(index.split(`|${ref}]]`).length, 2, ref);
  const start = fs.readFileSync(path.join(out, '00-START-HERE.md'), 'utf8');
  assert.ok(start.includes('<!-- ekb:begin -->') && start.includes('[[known_issue/_index|known_issue]] (3)') && start.includes('_ekb/export.json'));
  const doc = JSON.parse(fs.readFileSync(path.join(out, '_ekb', 'export.json'), 'utf8'));
  assert.equal(doc.format, 'ekb-export');
  assert.equal(doc.tables.revisions.length, (rows(loc.dbPath, 'SELECT 1 FROM revisions') as unknown[]).length);
  assert.equal(doc.tables.audit_events.filter((a: { action: string }) => a.action === 'export').length, 0);
  assert.deepEqual(fs.readdirSync(path.dirname(out)), ['vault']);
  assert.deepEqual(fs.readdirSync(out).sort(), ['00-START-HERE.md', '_ekb', 'known_issue']);
  const md = (rows(loc.dbPath, "SELECT detail FROM audit_events WHERE action = 'export'") as { detail: string }[])
    .filter((a) => JSON.parse(a.detail).format === 'md');
  assert.equal(md.length, 1);
}));

test('an existing 00-START-HERE.md gains a section and keeps its text (spec 9.1)', () => inSandbox((sb) => {
  const { loc } = project(sb);
  const out = sb.mkdir('v');
  fs.writeFileSync(path.join(out, '00-START-HERE.md'), '---\nid: MINE\n---\n\n# My map\n\nhand text\n');
  exportMd(loc, out);
  exportMd(loc, out);
  const t = fs.readFileSync(path.join(out, '00-START-HERE.md'), 'utf8');
  assert.ok(t.startsWith('---\nid: MINE\n---\n\n# My map\n\nhand text\n'));
  assert.equal(t.split('<!-- ekb:begin -->').length, 2);
}));

test('the export never overwrites a file it did not write (spec 9.1)', () => inSandbox((sb) => {
  const { loc, refs: [k1] } = project(sb) as { loc: ProjectLocation; refs: [string, string, string] };
  for (const hand of [`${k1}-crash-on-save.md`, '_index.md']) {
    const out = sb.mkdir(`v-${hand}`);
    fs.mkdirSync(path.join(out, 'known_issue'));
    const file = path.join(out, 'known_issue', hand);
    fs.writeFileSync(file, 'mine\n');
    assert.throws(() => exportMd(loc, out), (e: Error & { code?: string }) => e.code === 'VALIDATION' && e.message.includes(hand));
    assert.equal(fs.readFileSync(file, 'utf8'), 'mine\n');
    assert.ok(!fs.existsSync(path.join(out, '_ekb')));
  }
  const out = sb.mkdir('v-json');
  fs.mkdirSync(path.join(out, '_ekb'));
  fs.writeFileSync(path.join(out, '_ekb', 'export.json'), '{"format":"other"}');
  assert.throws(() => exportMd(loc, out), (e: Error & { code?: string }) => e.code === 'VALIDATION');
  assert.ok(!fs.existsSync(path.join(out, 'known_issue')));
}));

test('a second export rewrites its own notes and keeps a hand edit (spec 9.1)', () => inSandbox((sb) => {
  const { loc, refs: [k1, k2] } = project(sb) as { loc: ProjectLocation; refs: [string, string, string] };
  const out = sb.mkdir('v');
  exportMd(loc, out);
  const edited = path.join(out, 'known_issue', `${k1}-crash-on-save.md`);
  fs.writeFileSync(edited, fs.readFileSync(edited, 'utf8').replace('Open the file then save.', 'Edited in Obsidian.'));
  const bytes = fs.readFileSync(edited);
  const db = openProjectDb(loc);
  try { updateEntry(db, String(rows(loc.dbPath, `SELECT id FROM entries WHERE ref = '${k2}'`).map((r) => (r as { id: string }).id)[0]),
    { title: 'Renamed record' }); } finally { db.close(); }
  const r = exportMd(loc, out);
  assert.deepEqual(r.kept, [edited]);
  assert.deepEqual(fs.readFileSync(edited), bytes);
  const two = names(out).filter((n) => n.startsWith(`${k2}-`));
  assert.deepEqual(two, [`${k2}-escape.md`]);
  assert.ok(fs.readFileSync(path.join(out, 'known_issue', two[0]!), 'utf8').includes(`# ${k2} Renamed record`));
}));

test('the export never writes through a link or into a file path (spec 9.1)', () => inSandbox((sb) => {
  const { loc } = project(sb);
  for (const sub of ['known_issue', '_ekb']) {
    const out = sb.mkdir(`vl-${sub}`);
    const outside = sb.mkdir(`outside-${sub}`);
    fs.symlinkSync(outside, path.join(out, sub), 'junction');
    assert.throws(() => exportMd(loc, out), (e: Error & { code?: string }) => e.code === 'VALIDATION' && e.message.includes(sub));
    assert.deepEqual(fs.readdirSync(outside), []);
  }
  const out = sb.mkdir('vf');
  fs.writeFileSync(path.join(out, 'known_issue'), 'a file');
  assert.throws(() => exportMd(loc, out), (e: Error & { code?: string }) => e.code === 'VALIDATION' && e.message.includes('known_issue'));
}));

test('text added outside the editable fields is kept, not overwritten (spec 9.1)', () => inSandbox((sb) => {
  const { loc, refs: [k1, k2] } = project(sb) as { loc: ProjectLocation; refs: [string, string, string] };
  const out = sb.mkdir('v');
  exportMd(loc, out);
  const tail = path.join(out, 'known_issue', `${k1}-crash-on-save.md`);
  fs.appendFileSync(tail, '\nMy own remark\n');
  const status = path.join(out, 'known_issue', `${k2}-escape.md`);
  fs.writeFileSync(status, fs.readFileSync(status, 'utf8').replace('status: open', 'status: fixed'));
  const before = [fs.readFileSync(tail), fs.readFileSync(status)];
  const r = exportMd(loc, out);
  assert.deepEqual(r.kept.sort(), [tail, status].sort());
  assert.deepEqual([fs.readFileSync(tail), fs.readFileSync(status)], before);
  assert.ok(fs.readFileSync(tail, 'utf8').includes('My own remark'));
}));

test('a hand-added Links line and an edited archived: value are kept, not overwritten (spec 9.1, final review I6)', () => inSandbox((sb) => {
  const { loc, refs: [k1, , k3] } = project(sb) as { loc: ProjectLocation; refs: [string, string, string] };
  const out = sb.mkdir('v');
  exportMd(loc, out);
  const file = (ref: string) => path.join(out, 'known_issue', names(out).find((f) => f.startsWith(`${ref}-`))!);
  const linked = file(k1);
  fs.appendFileSync(linked, '- relates_to: [[some-other-note|My own link]]\n');
  const archived = file(k3);
  fs.writeFileSync(archived, fs.readFileSync(archived, 'utf8').replace('archived: 2026-12-05T10:00:00.000Z', 'archived: 2026-12-06T00:00:00.000Z'));
  const before = [fs.readFileSync(linked), fs.readFileSync(archived)];
  const r = exportMd(loc, out);
  assert.deepEqual(r.kept.sort(), [linked, archived].sort());
  assert.deepEqual([fs.readFileSync(linked), fs.readFileSync(archived)], before);
}));

test('export --format md writes the vault (ruling 15)', () => inSandbox(async (sb) => {
  const { loc } = project(sb);
  const io = fakeIo({ cwd: loc.root });
  const r = await cli(io, 'export', '--format', 'md', '--to', 'vault');
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.ok(fs.existsSync(path.join(loc.root, 'vault', '00-START-HERE.md')));
  openGlobalDb().close();
  const g = await cli(fakeIo({ cwd: sb.mkdir('anywhere') }), 'export', '--format', 'md', '--to', 'gv', '--global');
  assert.equal(g.code, 0, g.stdout + g.stderr);
}));

test('export writes an audit event (spec 12)', () => inSandbox((sb) => {
  const { loc } = project(sb);
  const out = sb.mkdir('o');
  withContext(loc.root, 'cli', (ctx) => { exportVault(ctx, 'project', out); exportJson(ctx, 'project', out); });
  const d = (rows(loc.dbPath, "SELECT channel, detail FROM audit_events WHERE action = 'export' ORDER BY id") as
    { channel: string; detail: string }[]).map((a) => JSON.parse(a.detail));
  assert.deepEqual(d.map((a) => a.format), ['json', 'md', 'json']);
  assert.deepEqual(d[1], { format: 'md', dir: out, entries: 3 });
}));

test('export to a folder with a space, an apostrophe and a non-ASCII letter (Review Focus 3)', () => inSandbox(async (sb) => {
  const { loc } = project(sb);
  const to = "Zo\u00eb O'Brien out";
  const io = fakeIo({ cwd: loc.root });
  assert.equal((await cli(io, 'export', '--format', 'json', '--to', to)).code, 0);
  assert.equal((await cli(io, 'export', '--format', 'md', '--to', to)).code, 0);
  const found = fs.readdirSync(path.join(loc.root, to));
  assert.ok(found.includes('00-START-HERE.md') && found.some((n) => n.endsWith('.json')));
}));

test('export --global exports the global database; bad usage is VALIDATION', () => inSandbox(async (sb) => {
  openGlobalDb().close();
  const cwd = sb.mkdir('anywhere');
  const io = fakeIo({ cwd });
  const g = await cli(io, 'export', '--format', 'json', '--to', 'g', '--global', '--json');
  assert.equal(g.code, 0, g.stdout + g.stderr);
  const doc = JSON.parse(fs.readFileSync(g.json().file, 'utf8'));
  assert.equal(doc.meta.scope, 'global');
  const bad = await cli(io, 'export', '--format', 'xml', '--to', 'x', '--json');
  assert.equal(bad.code, 1);
  assert.equal(bad.json().error.code, 'VALIDATION');
  const missing = await cli(io, 'export', '--format', 'json', '--json');
  assert.equal(missing.code, 1);
  assert.equal(missing.json().error.code, 'VALIDATION');
}));
