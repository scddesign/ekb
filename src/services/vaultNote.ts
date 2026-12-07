import type { Severity } from '../repo/types.ts';
import type { ReviewState } from './review.ts';

/** Pure: the text of one vault note, and the way back. No file, no database. */
export type NoteFields = { title: string; summary: string; body: string; severity: Severity | null; tags: string[] };
export type ParsedNote = NoteFields & {
  ekbId: string | null; ref: string | null; revision: number | null; status: string | null; ekbIndex: string | null;
};

/** The line after which everything in a note is display only. */
export const GENERATED = '<!-- ekb:generated -->';

type Row = Record<string, unknown>;

export function slug(title: string): string {
  const s = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  return s === '' ? 'note' : s;
}

const fence = (v: unknown): string => `\`\`\`json\n${JSON.stringify(v, null, 2)}\n\`\`\``;
/** A generated section must never hold the marker line, or a parse would end the body inside it. */
const defuse = (s: string): string => s.replaceAll(GENERATED, GENERATED.replace('-->', ' -->'));
const oneLine = (s: unknown): string => String(s).replace(/\s*[\r\n]+\s*/g, ' ');

/** `links` are the finished lines of the Links section. */
export function renderNote(e: Row, review: ReviewState, links: string[]): string {
  const ext = JSON.parse(String(e.ext)) as Record<string, unknown>;
  const evidence = JSON.parse(String(e.evidence)) as Array<Record<string, unknown>>;
  const front = ['---', `id: ${String(e.ref)}`, `ekb_id: ${String(e.id)}`, `type: ${String(e.category)}`,
    `status: ${String(e.status)}`, `severity: ${e.severity === null || e.severity === undefined ? '' : String(e.severity)}`,
    `tags: ${JSON.stringify(JSON.parse(String(e.tags)))}`, `created: ${String(e.created_at)}`, `updated: ${String(e.updated_at)}`,
    `revision: ${String(e.revision)}`, `review: ${review}`];
  if (e.archived_at) front.push(`archived: ${String(e.archived_at)}`);
  front.push('---');
  const summary = String(e.summary).split('\n').map((l) => (l === '' ? '>' : `> ${l}`));
  const generated = ['## Details', ''];
  for (const [k, v] of Object.entries(ext)) generated.push(`### ${k}`, '', typeof v === 'string' ? v : fence(v), '');
  generated.push('## Evidence', '');
  for (const ev of evidence) {
    const { kind, ...rest } = ev;
    generated.push(`- ${String(kind)}: ${typeof rest.summary === 'string' ? rest.summary : JSON.stringify(rest)}`);
  }
  generated.push('', '## Links', '', ...links);
  return [...front, '', `# ${String(e.ref)} ${oneLine(e.title)}`, '', ...summary, '', String(e.body), '', GENERATED,
    defuse(generated.join('\n')), ''].join('\n');
}

const unquote = (s: string): string => {
  const t = s.trim();
  return t.length >= 2 && (t[0] === '"' || t[0] === "'") && t.at(-1) === t[0] ? t.slice(1, -1) : t;
};

function parseTags(v: string, block: string[]): string[] {
  const t = v.trim();
  if (t === '') return block.map((l) => unquote(l.replace(/^\s*-\s*/, '')));
  if (t.startsWith('[')) {
    try {
      const j: unknown = JSON.parse(t);
      if (Array.isArray(j)) return j.map(String);
    } catch { /* not JSON: the [a, b] form */ }
    return t.replace(/^\[|\]$/g, '').split(',').map(unquote).filter((x) => x !== '');
  }
  return [unquote(t)];
}

/** null when the text has neither frontmatter nor a level-1 heading. */
export function parseNote(text: string): ParsedNote | null {
  let lines = text.replace(/^﻿/, '').replaceAll('\r\n', '\n').split('\n');
  const front = new Map<string, string>();
  let tagLines: string[] = [];
  let hasFront = false;
  if (lines[0]!.trim() === '---') {
    const end = lines.findIndex((l, i) => i > 0 && l.trim() === '---');
    if (end > 0) {
      hasFront = true;
      let inTags = false;
      for (const l of lines.slice(1, end)) {
        const m = /^([A-Za-z_][\w-]*)\s*:(.*)$/.exec(l);
        if (m) { front.set(m[1]!, m[2]!); inTags = m[1] === 'tags'; if (inTags) tagLines = []; continue; }
        if (inTags && /^\s*-\s/.test(l)) tagLines.push(l);
      }
      lines = lines.slice(end + 1);
    }
  }
  const h = lines.findIndex((l) => l.startsWith('# '));
  if (!hasFront && h < 0) return null;
  const id = front.has('id') ? unquote(front.get('id')!) : null;
  let title = '';
  let rest: string[] = lines;
  if (h >= 0) {
    title = lines[h]!.slice(2).trim();
    if (id !== null && title.startsWith(`${id} `)) title = title.slice(id.length + 1).trim();
    rest = lines.slice(h + 1);
  }
  let i = 0;
  while (i < rest.length && rest[i]!.trim() === '') i++;
  const summary: string[] = [];
  while (i < rest.length && rest[i]!.startsWith('>')) summary.push(rest[i++]!.replace(/^> ?/, ''));
  let marker = -1;
  for (let j = rest.length - 2; j >= i; j--) if (rest[j]!.trim() === GENERATED && rest[j + 1]!.trim() === '## Details') { marker = j; break; }
  const body = rest.slice(i, marker < 0 ? rest.length : marker).join('\n').trim();
  const get = (k: string): string | null => (front.has(k) ? unquote(front.get(k)!) : null);
  const rev = get('revision');
  return { title, summary: summary.join('\n'), body, severity: (get('severity') || null) as Severity | null,
    tags: front.has('tags') ? parseTags(front.get('tags')!, tagLines) : [],
    ekbId: get('ekb_id') || null, ref: id, revision: rev !== null && /^\d+$/.test(rev) ? Number(rev) : null,
    status: get('status') || null, ekbIndex: get('ekb_index') || null };
}

const norm = (s: string): string => s.replaceAll('\r\n', '\n').split('\n').map((l) => l.trimEnd()).join('\n').trim();

export function sameEditable(a: NoteFields, b: NoteFields): boolean {
  return norm(a.title) === norm(b.title) && norm(a.summary) === norm(b.summary) && norm(a.body) === norm(b.body)
    && a.severity === b.severity && a.tags.length === b.tags.length && a.tags.every((t, i) => t === b.tags[i]);
}

/** A revision snapshot (its tags are JSON text). */
export function snapshotFields(s: Row): NoteFields {
  return { title: String(s.title), summary: String(s.summary), body: String(s.body),
    severity: (s.severity ?? null) as Severity | null, tags: JSON.parse(String(s.tags)) as string[] };
}

const FRONT_KEYS = new Set(['id', 'ekb_id', 'type', 'status', 'severity', 'tags', 'created', 'updated', 'revision', 'review', 'archived']);

/**
 * True when a note holds anything EKB would not have written for some revision of its record: an unknown key, a
 * frontmatter value no revision had, or a line in the generated part that this export would not render. A link line
 * counts only when it is one of `links` (final review I6), so a note whose relationship changed since the last export
 * is kept rather than refreshed. The editable parts are not checked here (sameEditable does that).
 */
export function hasForeignText(text: string, snaps: Row[], links: string[]): boolean {
  const lines = text.replace(/^\uFEFF/, '').replaceAll('\r\n', '\n').split('\n').map((l) => l.trimEnd());
  const end = lines[0] === '---' ? lines.indexOf('---', 1) : -1;
  if (end < 0) return true;
  const last = snaps.at(-1)!;
  const sets: Record<string, Set<string>> = {
    id: new Set(snaps.map((s) => String(s.ref))), ekb_id: new Set([String(last.id)]), type: new Set([String(last.category)]),
    created: new Set([String(last.created_at)]), status: new Set(snaps.map((s) => String(s.status))),
    revision: new Set(snaps.map((s) => String(s.revision))), updated: new Set(snaps.map((s) => String(s.updated_at))),
    review: new Set(['unreviewed', 'agent-reviewed', 'owner-reviewed']),
    archived: new Set(snaps.filter((s) => s.archived_at).map((s) => String(s.archived_at))),
  };
  for (const l of lines.slice(1, end)) {
    const m = /^([A-Za-z_][\w-]*)\s*:(.*)$/.exec(l);
    if (!m) { if (/^\s*-\s/.test(l)) continue; return true; }
    if (!FRONT_KEYS.has(m[1]!)) return true;
    const set = sets[m[1]!];
    if (set && !set.has(unquote(m[2]!))) return true;
  }
  const rest = lines.slice(end + 1);
  let marker = -1;
  for (let j = rest.length - 2; j >= 0; j--) if (rest[j] === GENERATED && rest[j + 1] === '## Details') { marker = j; break; }
  if (marker < 0) return true;
  const allowed = new Set(snaps.flatMap((s) => renderNote(s, 'unreviewed', links).split('\n')));
  return rest.slice(marker + 1).some((l) => l !== '' && !allowed.has(l));
}
