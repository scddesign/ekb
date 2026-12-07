import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { stamp } from '../db/backup.ts';
import { refuseLink, withBlock, writeAtomic } from '../install/files.ts';
import { schemaVersion } from '../db/migrate.ts';
import { writeAudit } from '../repo/audit.ts';
import { EkbError } from '../repo/errors.ts';
import { dbFor, type Ctx } from './context.ts';
import type { Scope } from './refs.ts';
import { reviewState } from './review.ts';
import { hasForeignText, parseNote, renderNote, sameEditable, slug, snapshotFields } from './vaultNote.ts';

const TABLES = ['categories', 'lifecycle_transitions', 'components', 'entries', 'revisions', 'relationships',
  'approvals', 'audit_events', 'consultation_events', 'workflow_runs'] as const;

type Row = Record<string, unknown>;
export type ExportDoc = {
  format: 'ekb-export'; version: 1; exported_at: string; schema_version: number; meta: Row; tables: Record<string, Row[]>;
};

function audit(ctx: Ctx, db: DatabaseSync, detail: { format: string; dir: string; entries: number }): void {
  writeAudit(db, { actor: ctx.actor, channel: ctx.channel, action: 'export', detail });
}

/**
 * Spec 13: every table as stored (JSON columns stay text), one file, then one audit row.
 * ponytail: whole export held in memory; stream table by table if a database passes ~100 MB.
 */
export function exportJson(ctx: Ctx, scope: Scope, dir: string, at: Date = new Date(), name?: string):
  { file: string; entries: number; revisions: number } {
  const db = dbFor(ctx, scope);
  const meta = db.prepare('SELECT * FROM meta WHERE id = 1').get() as Row;
  const tables: Record<string, Row[]> = {};
  for (const t of TABLES) tables[t] = db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all() as Row[];
  const doc: ExportDoc = { format: 'ekb-export', version: 1, exported_at: at.toISOString(), schema_version: schemaVersion(db), meta, tables };
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name ?? `ekb-${String(meta.project_id)}-${stamp(at)}.json`);
  refuseLink(file);
  writeAtomic(file, JSON.stringify(doc, null, 2));
  const entries = tables.entries!.length;
  audit(ctx, db, { format: 'json', dir, entries });
  return { file, entries, revisions: tables.revisions!.length };
}

const oneLine = (s: unknown): string => String(s).replace(/\s*[\r\n]+\s*/g, ' ');
const alias = (s: string): string => s.replace(/[[\]|\r\n]+/g, ' ').trim();
const inside = (root: string, p: string): boolean => p.startsWith(root + path.sep);

function refuse(file: string, why: string): never {
  throw new EkbError('VALIDATION', `${file} ${why}; EKB will not overwrite it`, 'Move it or choose another folder.');
}

/**
 * Spec 9.1: an Obsidian vault (note per record, _index.md per category, 00-START-HERE.md) plus _ekb/export.json.
 * Every target is checked before the first write; a file EKB did not write is never overwritten, and a note
 * edited by hand is kept (listed in `kept`).
 */
export function exportVault(ctx: Ctx, scope: Scope, dir: string, at: Date = new Date()):
  { dir: string; notes: number; kept: string[]; json: string } {
  const db = dbFor(ctx, scope);
  const root = path.resolve(dir);
  refuseLink(root);
  const meta = db.prepare('SELECT * FROM meta WHERE id = 1').get() as Row;
  const rows = db.prepare('SELECT * FROM entries ORDER BY category, rid').all() as Row[];
  const rels = db.prepare(`SELECT r.type, r.from_id, r.to_id, r.to_global_id FROM relationships r ORDER BY r.rowid`).all() as Row[];
  const revs = new Map<string, Row[]>();
  const snapsOf = (id: unknown): Row[] => revs.get(String(id)) ?? [];
  for (const r of db.prepare('SELECT entry_id, snapshot FROM revisions ORDER BY rowid').all() as Row[]) {
    const l = revs.get(String(r.entry_id)) ?? [];
    l.push(JSON.parse(String(r.snapshot)) as Row);
    revs.set(String(r.entry_id), l);
  }
  const byId = new Map(rows.map((e) => [String(e.id), e]));
  const counts = new Map<string, number>();
  const known = new Map<string, Map<string, { name: string; parsed: NonNullable<ReturnType<typeof parseNote>> }>>();
  const names = new Map<string, string>();
  const writes: Array<() => void> = [];
  const kept: string[] = [];
  const safe = (file: string): string => {
    const p = path.resolve(file);
    if (!inside(root, p)) throw new EkbError('VALIDATION', `export path escapes the folder: ${file}`);
    refuseLink(p);
    return p;
  };

  for (const e of rows) {
    const cat = String(e.category);
    counts.set(cat, (counts.get(cat) ?? 0) + 1);
    if (!known.has(cat)) {
      const folder = safe(path.join(root, cat));
      const m = new Map<string, { name: string; parsed: NonNullable<ReturnType<typeof parseNote>> }>();
      if (fs.existsSync(folder)) {
        if (!fs.statSync(folder).isDirectory()) refuse(folder, 'is a file, not a folder');
        for (const f of fs.readdirSync(folder).sort()) {
          if (!f.endsWith('.md') || f === '_index.md') continue;
          const full = safe(path.join(folder, f));
          if (!fs.statSync(full).isFile()) continue;
          const parsed = parseNote(fs.readFileSync(full, 'utf8'));
          if (parsed?.ekbId && !m.has(parsed.ekbId)) m.set(parsed.ekbId, { name: f, parsed });
        }
      }
      known.set(cat, m);
    }
    names.set(String(e.id), known.get(cat)!.get(String(e.id))?.name ?? `${String(e.ref)}-${slug(String(e.title))}.md`);
  }
  const stem = (id: string): string => names.get(id)!.replace(/\.md$/, '');
  const target = (e: Row): string => `[[${stem(String(e.id))}|${String(e.ref)} ${alias(String(e.title))}]]`;

  for (const e of rows) {
    const cat = String(e.category);
    const file = safe(path.join(root, cat, names.get(String(e.id))!));
    const mine = known.get(cat)!.get(String(e.id));
    if (fs.existsSync(file) && !mine) refuse(file, 'exists and is not a note EKB wrote');
    const links = rels.flatMap((r) => {
      if (r.from_id === e.id) {
        return [`- ${String(r.type)}: ${r.to_id ? target(byId.get(String(r.to_id))!) : `global:${String(r.to_global_id)}`}`];
      }
      return r.to_id === e.id ? [`- ${String(r.type)} (in): ${target(byId.get(String(r.from_id))!)}`] : [];
    });
    if (mine && (!snapsOf(e.id).some((f) => sameEditable(mine.parsed, snapshotFields(f)))
      || hasForeignText(fs.readFileSync(file, 'utf8'), snapsOf(e.id), links))) { kept.push(file); continue; }
    const text = renderNote(e, reviewState({ revision: e.revision as number, reviewedRevision: e.reviewed_revision as number | null,
      reviewedBy: e.reviewed_by as 'owner' | 'agent' | null }), links);
    writes.push(() => writeAtomic(file, text));
  }

  for (const [cat, n] of counts) {
    const file = safe(path.join(root, cat, '_index.md'));
    if (fs.existsSync(file) && parseNote(fs.readFileSync(file, 'utf8'))?.ekbIndex == null) refuse(file, 'exists and is not an EKB index');
    const lines = rows.filter((e) => e.category === cat).map((e) =>
      `- [[${stem(String(e.id))}|${String(e.ref)}]]  ${String(e.status)}  ${oneLine(e.title)}`);
    const text = `---\nid: ${cat.toUpperCase()}-INDEX\ntype: index\nekb_index: ${cat}\n---\n\n# ${cat} (${n})\n\n${lines.join('\n')}\n`;
    writes.push(() => writeAtomic(file, text));
  }

  const start = safe(path.join(root, '00-START-HERE.md'));
  const day = at.toISOString().slice(0, 10);
  const section = [`Exported ${at.toISOString()} from ${String(meta.name)} (${String(meta.project_id)}).`, '',
    ...[...counts].map(([c, n]) => `- [[${c}/_index|${c}]] (${n})`), '',
    'The lossless copy is `_ekb/export.json`.'].join('\n');
  const old = fs.existsSync(start) ? fs.readFileSync(start, 'utf8') : null;
  const startText = withBlock(old ?? `---\nid: START-HERE\ntype: index\nstatus: active\ntags: [index, moc]\ncreated: ${day}\nupdated: ${day}\n---\n\n# Start here\n`, section);
  writes.push(() => writeAtomic(start, startText));

  const jsonFile = safe(path.join(root, '_ekb', 'export.json'));
  if (fs.existsSync(jsonFile)) {
    let format: unknown;
    try { format = (JSON.parse(fs.readFileSync(jsonFile, 'utf8')) as Row).format; } catch { format = null; }
    if (format !== 'ekb-export') refuse(jsonFile, 'exists and is not an EKB export');
  }
  const ekbDir = safe(path.join(root, '_ekb'));
  if (fs.existsSync(ekbDir) && !fs.statSync(ekbDir).isDirectory()) refuse(ekbDir, 'is a file, not a folder');

  fs.mkdirSync(root, { recursive: true });
  for (const cat of counts.keys()) fs.mkdirSync(path.join(root, cat), { recursive: true });
  for (const w of writes) w();
  const j = exportJson(ctx, scope, path.join(root, '_ekb'), at, 'export.json');
  audit(ctx, db, { format: 'md', dir: root, entries: rows.length });
  return { dir: root, notes: rows.length - kept.length, kept, json: j.file };
}
