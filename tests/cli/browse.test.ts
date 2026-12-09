import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { ensureProject } from '../../src/project/discover.ts';
import { startBrowse } from '../../src/services/browse.ts';
import { withContext } from '../../src/services/context.ts';
import { createRecord, archiveRecord, updateRecord } from '../../src/services/records.ts';
import { sandbox } from '../helpers.ts';
import { cli, fakeIo } from './helpers.ts';

function get(port: number, p: string, host = `127.0.0.1:${port}`): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p, headers: { host } }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode!, body }));
    }).on('error', reject);
  });
}

test('browse serves every known project database read-only, archived entries included', async () => {
  const sb = sandbox();
  try {
    const a = sb.mkdir('a');
    sb.gitInit(a);
    ensureProject(a, { name: 'A', db: 'local' });
    const b = sb.mkdir('b');
    sb.gitInit(b);
    ensureProject(b, { name: 'B', db: 'profile' });
    withContext(a, 'cli', (ctx) => {
      createRecord(ctx, { category: 'lesson', title: 'Check the tunnel <first>', summary: 'Tunnel first' });
      const old = createRecord(ctx, { category: 'risk', title: 'Old risk here', summary: 's' });
      archiveRecord(ctx, { ref: old.ref, expectedRevision: old.revision, reason: 'gone' });
      const adr = createRecord(ctx, { category: 'decision', title: 'Use SQLite for storage', summary: 'Chosen' });
      updateRecord(ctx, { ref: adr.ref, expectedRevision: adr.revision, patch: {}, transitionTo: 'accepted', reason: 'agreed' });
      const wf = createRecord(ctx, { category: 'debt', title: 'Leave the old exporter', summary: 'Not worth it' });
      // open -> wont_fix flags the record for review: closed status, but still needs action until the owner reviews it.
      updateRecord(ctx, { ref: wf.ref, expectedRevision: wf.revision, patch: {}, transitionTo: 'wont_fix', reason: 'skip' });
    });

    // Run from an unrelated folder: projects come from the known-projects list, both storage modes.
    const server = await startBrowse(sb.mkdir('elsewhere'), 0);
    const port = (server.address() as { port: number }).port;
    try {
      const dbs = JSON.parse((await get(port, '/api/dbs')).body) as string[];
      const names = [];
      for (let i = 0; i < dbs.length; i++) names.push(JSON.parse((await get(port, `/api/db?i=${i}`)).body));
      const proj = names.find((d) => d.meta.name === 'A');
      assert.ok(proj, JSON.stringify(dbs));
      assert.ok(names.some((d) => d.meta.name === 'B'));
      assert.deepEqual(proj.entries.map((e: { title: string }) => e.title).sort(),
        ['Check the tunnel <first>', 'Leave the old exporter', 'Old risk here', 'Use SQLite for storage']);
      assert.ok(proj.entries.find((e: { title: string }) => e.title === 'Old risk here').archived_at);
      // Grouping: open or awaiting review needs action; a settled status that nobody has to review does not.
      const action = Object.fromEntries(proj.entries.map((e: { title: string; needs_action: number }) => [e.title, e.needs_action]));
      assert.deepEqual(action, { 'Check the tunnel <first>': 1, 'Leave the old exporter': 1, 'Old risk here': 1,
        'Use SQLite for storage': 0 });

      assert.match((await get(port, '/')).body, /<title>EKB brain<\/title>/);
      assert.equal((await get(port, '/api/db?i=99')).status, 404);
      assert.equal((await get(port, '/api/dbs', `evil.example:${port}`)).status, 403);

      // The port is taken: a usage error that says so.
      const r = await cli(fakeIo({ cwd: a }), 'browse', '--port', String(port), '--json');
      assert.equal(r.code, 1);
      assert.match(r.json().error.message, /in use/);
    } finally {
      server.close();
    }
  } finally {
    sb.cleanup();
  }
});
