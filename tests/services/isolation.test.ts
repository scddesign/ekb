import assert from 'node:assert/strict';
import { test } from 'node:test';
import { initProject } from '../../src/project/discover.ts';
import { withContext } from '../../src/services/context.ts';
import { getRecord, listRecords, searchRecords } from '../../src/services/read.ts';
import { createRecord } from '../../src/services/records.ts';
import { sandbox } from '../helpers.ts';

test('isolation (spec 6): project B is invisible from project A', () => {
  const sb = sandbox();
  try {
    const a = sb.mkdir('a'); const b = sb.mkdir('b');
    for (const [d, n] of [[a, 'proj-a'], [b, 'proj-b']] as const) { sb.gitInit(d); initProject(d, { name: n, db: 'profile' }); }
    let bId = '';
    withContext(b, 'mcp', (ctx) => {
      createRecord(ctx, { category: 'known_issue', title: 'B only', summary: 's', components: ['api'] });
      bId = getRecord(ctx, { ref: 'KI-1' }).id as string;
    });
    withContext(a, 'mcp', (ctx) => {
      createRecord(ctx, { category: 'lesson', title: 'A lesson', summary: 's', components: ['api'] });
      assert.deepEqual(searchRecords(ctx, { query: 'B only' }).results, []);
      assert.throws(() => getRecord(ctx, { ref: 'KI-1' }), { code: 'NOT_FOUND' });
      assert.throws(() => getRecord(ctx, { ref: bId }), { code: 'NOT_FOUND' });
      const all = [...listRecords(ctx, { category: 'known_issue' }).items, ...listRecords(ctx, { category: 'lesson' }).items];
      assert.ok(all.every((r) => r.id !== bId));
      assert.deepEqual(searchRecords(ctx, { components: ['api'] }).results.map((r) => r.title), ['A lesson']);
    });
  } finally { sb.cleanup(); }
});
