import http from 'node:http';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { globalDbPath } from '../db/paths.ts';
import { findProject } from '../project/discover.ts';
import { knownProjects } from '../project/known.ts';
import { EkbError } from '../repo/errors.ts';

/** The global database, the cwd's project and every known project's: those that exist, without duplicates. */
export function browsableDbs(cwd: string): string[] {
  const dbPath = (dir: string) => { try { return findProject(dir)?.dbPath; } catch { return undefined; } };
  const all = [globalDbPath(), dbPath(cwd), ...knownProjects().map((p) => dbPath(p.root))];
  return [...new Set(all.filter((f): f is string => !!f && fs.existsSync(f)))];
}

/** Opened read-only, so browsing never migrates, locks or changes a database. */
function readDb(file: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const meta = db.prepare('SELECT scope, name FROM meta WHERE id = 1').get();
    const entries = db.prepare(`SELECT ref, category, title, summary, body, status, severity, epistemic, tags,
      applies_paths, ext, updated_at, archived_at FROM entries ORDER BY updated_at DESC`).all();
    return { file, meta, entries };
  } finally {
    db.close();
  }
}

/** Serves the viewer on 127.0.0.1 only; resolves once it listens. port 0 picks a free one. */
export function startBrowse(cwd: string, port: number): Promise<http.Server> {
  const dbs = browsableDbs(cwd);
  const json = (res: http.ServerResponse, body: unknown, status = 200) =>
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    // DNS rebinding: a web page could point its own name at 127.0.0.1; only a local Host may read.
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host ?? '')) return json(res, { error: 'forbidden host' }, 403);
    try {
      if (url.pathname === '/api/dbs') return json(res, dbs);
      if (url.pathname === '/api/db') {
        const file = dbs[Number(url.searchParams.get('i'))];
        return file ? json(res, readDb(file)) : json(res, { error: 'no such database' }, 404);
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(PAGE);
    } catch (e) {
      json(res, { error: e instanceof Error ? e.message : String(e) }, 500);
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', (e: NodeJS.ErrnoException) => reject(e.code === 'EADDRINUSE'
      ? new EkbError('VALIDATION', `port ${port} is in use`, `ekb browse may already be running: open http://127.0.0.1:${port}, or pass --port <n>`)
      : e));
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

// Every value reaches innerHTML through esc().
const PAGE = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>EKB brain</title><style>
body{font:14px system-ui,sans-serif;margin:0;background:#f6f6f4;color:#222}
header{position:sticky;top:0;background:#fff;border-bottom:1px solid #ddd;padding:10px 16px;display:flex;gap:8px;flex-wrap:wrap;align-items:center}
select,input{font:inherit;padding:4px 6px}input[type=search]{flex:1;min-width:200px}
main{padding:12px 16px;max-width:1100px}details{background:#fff;border:1px solid #ddd;border-radius:6px;margin:6px 0;padding:8px 12px}
summary{cursor:pointer}.ref{font-family:monospace;color:#555;margin-right:6px}.pill{display:inline-block;font-size:12px;padding:0 6px;border-radius:9px;background:#eee;margin-left:4px}
.archived{opacity:.55}pre{white-space:pre-wrap;background:#fafafa;padding:8px;border-radius:4px}.muted{color:#666;font-size:12px}
</style></head><body><header>
<label>Database <select id="db"></select></label>
<label>Category <select id="cat"><option value="">all</option></select></label>
<label><input type="checkbox" id="arch"> show archived</label>
<input type="search" id="q" placeholder="Search title, summary, body, tags" aria-label="Search">
<span id="count" class="muted"></span></header><main id="list"></main>
<script>
const $=(id)=>document.getElementById(id);let data={entries:[]};
const esc=(s)=>String(s??'').replace(/[&<>"]/g,(c)=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
async function load(){
  data=await (await fetch('/api/db?i='+$('db').value)).json();
  if(data.error){$('list').textContent=data.error;data={entries:[]};return;}
  const cats=[...new Set(data.entries.map((e)=>e.category))].sort();
  $('cat').innerHTML='<option value="">all</option>'+cats.map((c)=>'<option>'+esc(c)+'</option>').join('');render();
}
function render(){
  const q=$('q').value.toLowerCase(),cat=$('cat').value,arch=$('arch').checked;
  const rows=data.entries.filter((e)=>(arch||!e.archived_at)&&(!cat||e.category===cat)&&
    (!q||[e.ref,e.title,e.summary,e.body,e.tags].join(' ').toLowerCase().includes(q)));
  $('count').textContent=rows.length+' of '+data.entries.length;
  $('list').innerHTML=rows.map((e)=>'<details class="'+(e.archived_at?'archived':'')+'"><summary><span class="ref">'+esc(e.ref)+'</span>'+esc(e.title)+
    '<span class="pill">'+esc(e.category)+'</span><span class="pill">'+esc(e.status)+'</span>'+(e.severity?'<span class="pill">'+esc(e.severity)+'</span>':'')+
    '</summary><p>'+esc(e.summary)+'</p>'+(e.body?'<pre>'+esc(e.body)+'</pre>':'')+
    '<p class="muted">'+esc(e.epistemic)+' | tags '+esc(e.tags)+' | paths '+esc(e.applies_paths)+' | ext '+esc(e.ext)+' | updated '+esc(e.updated_at)+(e.archived_at?' | archived '+esc(e.archived_at):'')+'</p></details>').join('')||'<p>No entries.</p>';
}
fetch('/api/dbs').then((r)=>r.json()).then((l)=>{$('db').innerHTML=l.map((d,i)=>'<option value="'+i+'">'+esc(d)+'</option>').join('');if(l.length)load();else $('list').textContent='No EKB databases found.';});
$('db').onchange=load;$('cat').onchange=render;$('arch').onchange=render;$('q').oninput=render;
</script></body></html>`;
