import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { openGlobalDb } from '../../src/db/open.ts';
import { globalDbPath } from '../../src/db/paths.ts';
import { ensureProject, findProject } from '../../src/project/discover.ts';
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
      // A confirmed known issue is a documented trap with its workaround: done. A confirmed open issue is unfixed.
      for (const [category, title] of [['known_issue', 'Scripts to the WAF get a 403'], ['open_issue', 'Export drops the last row']]) {
        const c = createRecord(ctx, { category, title, summary: 's' });
        const i = updateRecord(ctx, { ref: c.ref, expectedRevision: c.revision, patch: {}, transitionTo: 'investigating', reason: 'r' });
        updateRecord(ctx, { ref: c.ref, expectedRevision: i.revision, patch: {}, transitionTo: 'confirmed', reason: 'r' });
      }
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
        ['Check the tunnel <first>', 'Export drops the last row', 'Leave the old exporter', 'Old risk here',
          'Scripts to the WAF get a 403', 'Use SQLite for storage']);
      assert.ok(proj.entries.find((e: { title: string }) => e.title === 'Old risk here').archived_at);
      // Grouping: open or awaiting review needs action; a settled status that nobody has to review does not.
      const action = Object.fromEntries(proj.entries.map((e: { title: string; needs_action: number }) => [e.title, e.needs_action]));
      assert.deepEqual(action, { 'Check the tunnel <first>': 1, 'Leave the old exporter': 1, 'Old risk here': 1,
        'Use SQLite for storage': 0, 'Scripts to the WAF get a 403': 0, 'Export drops the last row': 1 });

      assert.match((await get(port, '/')).body, /<title>EKB brain<\/title>/);
      assert.equal((await get(port, '/api/db?i=99')).status, 404);
      assert.equal((await get(port, '/api/dbs', `evil.example:${port}`)).status, 403);

      // The page opens the first database: the cwd's project, then known projects; global is last.
      openGlobalDb().close();
      const fromA = await startBrowse(a, 0);
      try {
        const list = JSON.parse((await get((fromA.address() as { port: number }).port, '/api/dbs')).body) as string[];
        assert.equal(list[0], findProject(a)!.dbPath);
        assert.equal(list.at(-1), globalDbPath());
      } finally {
        fromA.close();
      }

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

test('with category "all", every entry that needs action is listed first, awaiting review on top', async () => {
  const vm = await import('node:vm');
  const sb = sandbox();
  const server = await startBrowse(sb.mkdir('x'), 0);
  try {
    const page = (await get((server.address() as { port: number }).port, '/')).body;
    const script = page.slice(page.indexOf('<script>') + 8, page.indexOf('</script>'));
    const el: Record<string, { value: string; checked?: boolean; innerHTML: string; textContent: string; selectedOptions: unknown[] }> = {};
    for (const id of ['db', 'cat', 'arch', 'q', 'count', 'list']) el[id] = { value: '', checked: false, innerHTML: '', textContent: '', selectedOptions: [] };
    const e = (ref: string, category: string, needs_action: number, awaiting_review = 0) =>
      ({ ref, category, title: ref, status: 's', needs_action, awaiting_review, archived_at: null });
    // fetch never settles: the test drives render() with its own data.
    const ctx = vm.createContext({ document: { getElementById: (id: string) => el[id] }, location: { hash: '' },
      history: { replaceState() {} }, fetch: () => new Promise(() => {}), URLSearchParams });
    vm.runInContext(script, ctx);
    vm.runInContext('data=' + JSON.stringify({ entries: [e('ADR-1', 'decision', 0), e('OI-1', 'open_issue', 1),
      e('ADR-2', 'decision', 1, 1), e('LL-1', 'lesson', 0)] }) + ';render()', ctx);
    const html = el.list.innerHTML;
    const at = (ref: string) => html.indexOf('>' + ref + '<');
    assert.ok(at('ADR-2') < at('OI-1') && at('OI-1') < at('ADR-1') && at('ADR-1') < at('LL-1'), html);
    assert.equal(html.split('"ref">OI-1<').length, 2, 'listed once');
  } finally {
    server.close();
    sb.cleanup();
  }
});
