import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openDb } from '../../src/db/open.ts';
import { getEntry } from '../../src/repo/entries.ts';
import { type Ctx, withContext } from '../../src/services/context.ts';
import { createRecord, linkRecords, recordVerification, updateRecord } from '../../src/services/records.ts';
import { cli, fakeIo } from '../cli/helpers.ts';
import { approve } from '../fixture.ts';
import { sandbox } from '../helpers.ts';

const ORDER = { entries: 'id', relationships: 'from_id, to_id, type', revisions: 'entry_id, revision', approvals: 'id' } as const;

function rowsOf(file: string): Record<string, unknown[]> {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return Object.fromEntries(Object.entries(ORDER).map(([t, by]) => [t, db.prepare(`SELECT * FROM ${t} ORDER BY ${by}`)
      .all().map((r) => ({ ...r }))]));
  } finally { db.close(); }
}

const rev = (ctx: Ctx, ref: string) => getEntry(ctx.project!.db, ref)!.revision;

test('Scenario H: a backup restored in isolation proves records, relationships, revisions, an FTS rebuild, then search', async () => {
  const sb = sandbox();
  try {
    const dir = sb.mkdir('proj');
    sb.gitInit(dir);
    const io = fakeIo({ cwd: dir });

    // 1. init, then six records in four categories through the services.
    const init = await cli(io, 'init', '--name', 'scenario-h', '--json');
    assert.equal(init.code, 0, init.stdout + init.stderr);
    const { id: projectId, db_path: live } = init.json() as { id: string; db_path: string };
    const refs = withContext(dir, 'mcp', (ctx) => {
      const mk = (category: string, title: string, ext: Record<string, unknown> = {}) =>
        createRecord(ctx, { category, title, summary: `${title} summary`, ext }).ref;
      const ki = mk('known_issue', 'Printer spooler drops jobs');
      const ki2 = mk('known_issue', 'Clock skew breaks token refresh');
      const risk = mk('risk', 'Vendor webhook replay', { scope: { components: ['billing'], severity_ceiling: 'medium' } });
      const pc = mk('test_precondition', 'Staging mailbox reachable');
      const lesson = mk('lesson', 'Pin the compiler version');
      const decision = mk('decision', 'Adopt append-only ledger');
      updateRecord(ctx, { ref: ki, expectedRevision: 1, patch: { title: 'Printer spooler drops large jobs' }, reason: 'narrow' });
      updateRecord(ctx, { ref: ki, expectedRevision: 2, patch: { title: 'Printer spooler drops oversized jobs' }, reason: 'reword' });
      linkRecords(ctx, { fromRef: ki, toRef: lesson, type: 'relates_to' });
      linkRecords(ctx, { fromRef: decision, toRef: ki2, type: 'mitigates' });
      recordVerification(ctx, { ref: pc, expectedRevision: rev(ctx, pc), method: 'manual', result: 'pass',
        evidence: { kind: 'test', ref: 'run-1', summary: 'mailbox answered' } });
      for (const s of ['under_assessment', 'pending_acceptance']) {
        updateRecord(ctx, { ref: risk, expectedRevision: rev(ctx, risk), patch: {}, transitionTo: s, reason: `to ${s}` });
      }
      return { ki, risk };
    });
    // A fixture approvals row on a plain connection: history that the backup and restore must carry (no longer a gate).
    const plain = openDb(live);
    try {
      const r = getEntry(plain, refs.risk)!;
      approve(plain, { entryId: r.id, revision: r.revision, baseSha: r.contentSha, kind: 'transition', toStatus: 'accepted' });
    } finally { plain.close(); }
    const accepted = withContext(dir, 'cli', (ctx) => updateRecord(ctx, { ref: refs.risk, expectedRevision: rev(ctx, refs.risk),
      patch: {}, transitionTo: 'accepted', reason: 'replay window is short' }));
    assert.equal(accepted.status, 'accepted');

    // 2. backup.
    const bk = await cli(io, 'backup', '--json');
    assert.equal(bk.code, 0, bk.stdout + bk.stderr);
    const file = bk.json().file as string;

    // 3. the expected rows, from the live database.
    const expected = rowsOf(live);
    assert.equal(expected.entries!.length, 6);
    assert.equal(expected.relationships!.length, 2);
    assert.equal(expected.approvals!.length, 1);

    // 4. isolation: another EKB_HOME, another folder.
    const iso = sb.mkdir('isolated');
    process.env.EKB_HOME = path.join(iso, 'home');
    let restored: string;
    try {
      restored = path.join(iso, 'restored.db');
      const r = await cli(fakeIo({ cwd: iso }), 'restore', file, '--to', restored, '--json');
      assert.equal(r.code, 0, r.stdout + r.stderr);
      const rep = r.json();
      assert.equal(rep.ok, true);
      assert.equal(rep.fts.rebuilt, true);
      assert.deepEqual(rep.fts.misses, []);
      assert.deepEqual(rep.revision_gaps, []);
      assert.equal(rep.orphan_links, 0);
      assert.equal(rep.counts.entries, expected.entries!.length);
      assert.equal(rep.counts.relationships, expected.relationships!.length);
      assert.equal(rep.counts.revisions, expected.revisions!.length);
      assert.equal(rep.counts.approvals, expected.approvals!.length);
    } finally { process.env.EKB_HOME = sb.home; }

    // 5. the restored file holds the same rows.
    assert.deepEqual(rowsOf(restored), expected);

    // 6. the live database is gone: search exits 3 and points at restore.
    for (const f of [live, `${live}-wal`, `${live}-shm`]) fs.rmSync(f, { force: true });
    const gone = await cli(io, 'search', 'spooler', '--json');
    assert.equal(gone.code, 3, gone.stdout);
    assert.equal(gone.json().error.code, 'DB_UNAVAILABLE');
    assert.match(gone.json().error.hint, /ekb restore/);

    // 7. the owner replaces the live database from the backup in one step (O1).
    const rl = await cli(fakeIo({ cwd: dir }), 'restore', file, '--replace-live', '--json');
    assert.equal(rl.code, 0, rl.stdout + rl.stderr);
    assert.equal(rl.json().replaced_file, null);

    // 8. search, relations, history.
    const s = await cli(io, 'search', 'spooler', '--json');
    assert.equal(s.code, 0, s.stdout);
    assert.deepEqual(s.json().results.map((x: { ref: string }) => x.ref), [refs.ki]);
    const g = await cli(io, 'get', refs.ki, '--history', '--relations', '--json');
    assert.equal(g.code, 0, g.stdout);
    assert.deepEqual(g.json().revisions.map((x: { revision: number }) => x.revision), [1, 2, 3]);
    assert.equal(g.json().links.length, 1);
    assert.equal(g.json().links[0].type, 'relates_to');
    const h = await cli(io, 'history', refs.ki, '--revision', '1', '--json');
    assert.equal(h.code, 0, h.stdout);
    assert.equal(h.json().snapshot.title, 'Printer spooler drops jobs');
  } finally { sb.cleanup(); }
});
