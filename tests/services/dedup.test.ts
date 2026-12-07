import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openGlobalDb } from '../../src/db/open.ts';
import { initProject } from '../../src/project/discover.ts';
import { listAudit } from '../../src/repo/audit.ts';
import { getEntry } from '../../src/repo/entries.ts';
import { EkbError } from '../../src/repo/errors.ts';
import { type Ctx, withContext } from '../../src/services/context.ts';
import { checkDuplicates } from '../../src/services/dedup.ts';
import { fingerprint, jaccard, tokens } from '../../src/services/fingerprint.ts';
import { ftsQuery } from '../../src/services/fts.ts';
import { createRecord } from '../../src/services/records.ts';
import { sandbox } from '../helpers.ts';

function withProject(fn: (ctx: Ctx) => void, opts: { global?: boolean } = {}): void {
  const sb = sandbox();
  try {
    const dir = sb.mkdir('proj');
    sb.gitInit(dir);
    initProject(dir, { name: 'dedup', db: 'profile' });
    if (opts.global) openGlobalDb().close();
    withContext(dir, 'mcp', fn);
  } finally { sb.cleanup(); }
}

test('fingerprint ignores numbers, quoted values, paths and hex', () => {
  const a = fingerprint('known_issue', 'api', 'Port 3307 refused at C:\\x\\y.js "abc"');
  const b = fingerprint('known_issue', 'api', "port 5432 refused at /a/b.js 'zz'");
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.notEqual(fingerprint('known_issue', 'web', 'Port 3307 refused at C:\\x\\y.js "abc"'), a);
  assert.deepEqual(tokens('Commit deadbeef01 and 01ARZ3NDEKTSV4RRFFQ69G5FAV failed, failed'), ['commit', 'and', 'failed']);
  assert.equal(jaccard(['a', 'b'], ['b', 'c']), 1 / 3);
  assert.equal(jaccard([], []), 0);
});

test('checkDuplicates finds a fingerprint match and a paraphrase above 0.5, and ignores an unrelated title', () =>
  withProject((ctx) => {
    const fp = createRecord(ctx, { category: 'known_issue', title: 'Worker port 4000 stays open', summary: 's',
      components: ['api'], ext: { symptom: 'listen EADDRINUSE on port 4000' } });
    const para = createRecord(ctx, { category: 'known_issue', title: 'Tunnel to the dev database drops',
      summary: 's', ext: { symptom: 'connection refused by the tunnel' } });
    createRecord(ctx, { category: 'known_issue', title: 'Billing exports are slow', summary: 's' });
    createRecord(ctx, { category: 'lesson', title: 'Tunnel to the dev database drops', summary: 's' });

    const r = checkDuplicates(ctx, { category: 'known_issue', title: 'Worker port 5000 stays open',
      symptomOrEvidence: 'listen EADDRINUSE on port 5000', components: ['api'] });
    const hit = r.candidates.find((c) => c.ref === fp.ref);
    assert.ok(hit, JSON.stringify(r));
    assert.equal(hit.fingerprint_match, true);
    assert.equal(hit.scope, 'project');

    const p = checkDuplicates(ctx, { category: 'known_issue', title: 'The dev database tunnel drops',
      symptomOrEvidence: 'connection refused by tunnel' });
    assert.deepEqual(p.candidates.map((c) => c.ref), [para.ref]);
    assert.equal(p.candidates[0]!.fingerprint_match, false);
    assert.ok(p.candidates[0]!.score >= 0.5);

    const none = checkDuplicates(ctx, { category: 'known_issue', title: 'Login page renders blank', symptomOrEvidence: '' });
    assert.deepEqual(none.candidates, []);
  }));

test('create fails with DUPLICATE_CANDIDATES unless every strong candidate is acknowledged (spec 8)', () =>
  withProject((ctx) => {
    const base = { category: 'known_issue', summary: 's', ext: { symptom: 'connection refused by the tunnel' } };
    const a = createRecord(ctx, { ...base, title: 'Tunnel to the dev database drops' });
    const b = createRecord(ctx, { ...base, title: 'Tunnel to the dev database drops',
      acknowledgeCandidates: [{ ref: a.ref, reason: 'a second host' }] });
    const input = { ...base, title: 'The dev database tunnel drops' };
    let err: unknown;
    try { createRecord(ctx, input); } catch (e) { err = e; }
    assert.ok(err instanceof EkbError && err.code === 'DUPLICATE_CANDIDATES', String(err));
    const refs = (err.details as { candidates: { ref: string }[] }).candidates.map((c) => c.ref).sort();
    assert.deepEqual(refs, [a.ref, b.ref].sort());

    assert.throws(() => createRecord(ctx, { ...input, acknowledgeCandidates: [{ ref: a.ref, reason: 'different host' }] }),
      (e: unknown) => e instanceof EkbError && e.code === 'DUPLICATE_CANDIDATES');
    const c = createRecord(ctx, { ...input, acknowledgeCandidates: [
      { ref: a.ref, reason: 'different host' }, { ref: b.ref, reason: 'different port' }] });
    assert.equal(c.created, true);
    const id = getEntry(ctx.project!.db, c.ref)!.id;
    const ack = listAudit(ctx.project!.db, id).find((x) => x.action === 'acknowledge_candidates');
    assert.deepEqual(ack?.detail, { ref: c.ref, acknowledged: [
      { ref: a.ref, reason: 'different host' }, { ref: b.ref, reason: 'different port' }] });
  }));

test('control characters never reach FTS MATCH', () => withProject((ctx) => {
  assert.deepEqual(checkDuplicates(ctx, { category: 'known_issue', title: 'a\u0000b', symptomOrEvidence: '' }).candidates, []);
  const q = ftsQuery('\u0000z');
  assert.equal(q, '"z"');
  ctx.project!.db.prepare('SELECT count(*) AS c FROM entries_fts WHERE entries_fts MATCH ?').get(q!);
}));

test('T4f: acknowledgement reasons are trimmed and refs keep their scope', () => withProject((ctx) => {
  const base = { category: 'known_issue', summary: 's', ext: { symptom: 'connection refused by the tunnel' } };
  const a = createRecord(ctx, { ...base, title: 'Tunnel to the dev database drops' });
  const input = { ...base, title: 'The dev database tunnel drops' };
  const dup = (e: unknown) => e instanceof EkbError && e.code === 'DUPLICATE_CANDIDATES';
  assert.throws(() => createRecord(ctx, { ...input, acknowledgeCandidates: [{ ref: a.ref, reason: '   ' }] }),
    (e: unknown) => e instanceof EkbError && e.code === 'VALIDATION');
  assert.throws(() => createRecord(ctx, { ...input, acknowledgeCandidates: [{ ref: `global:${a.ref}`, reason: 'other db' }] }), dup);
  const c = createRecord(ctx, { ...input, acknowledgeCandidates: [{ ref: a.ref, reason: '  second host  ' }] });
  const id = getEntry(ctx.project!.db, c.ref)!.id;
  assert.deepEqual(listAudit(ctx.project!.db, id).find((x) => x.action === 'acknowledge_candidates')?.detail,
    { ref: c.ref, acknowledged: [{ ref: a.ref, reason: 'second host' }] });
}));

test('T4h: a global DUPLICATE_CANDIDATES prints scoped refs that acknowledge', () => withProject((ctx) => {
  const base = { category: 'standard', summary: 's', ext: { symptom: 'timestamps drift between hosts' } };
  const a = createRecord(ctx, { ...base, title: 'Store timestamps in UTC' }, 'global');
  const input = { ...base, title: 'Timestamps are stored in UTC' };
  let err: unknown;
  try { createRecord(ctx, input, 'global'); } catch (e) { err = e; }
  assert.ok(err instanceof EkbError && err.code === 'DUPLICATE_CANDIDATES', String(err));
  const printed = `global:${a.ref}`;
  assert.ok(err.message.includes(printed), err.message);
  assert.ok(err.hint?.includes(printed), err.hint);
  assert.equal(createRecord(ctx, { ...input, acknowledgeCandidates: [{ ref: printed, reason: 'a different rule' }] }, 'global').created,
    true);
}, { global: true }));
