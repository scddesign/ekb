import { EkbError } from '../repo/errors.ts';
import { getEntry } from '../repo/entries.ts';
import { type Ctx, dbFor } from './context.ts';
import { fingerprint, jaccard, tokens } from './fingerprint.ts';
import { ftsQuery } from './fts.ts';
import { acceptedScope, scopeViolations } from './reassess.ts';
import type { Scope } from './refs.ts';
import { CAPS, cleanText, globHits, relPathInside } from './validate.ts';

/** Spec 7.4: a candidate at or above this token Jaccard similarity is strong. */
export const STRONG = 0.5;

export type CheckInput = { category: string; title: string; symptomOrEvidence: string; summary?: string;
  components?: string[]; files?: string[]; cwe?: string[] };
export type Candidate = { ref: string; scope: Scope; score: number; fingerprint_match: boolean };
export type CheckResult = { candidates: Candidate[]; matching_accepted_risks: { ref: string; in_scope: boolean; reasons: string[] }[] };

/** The text a record is fingerprinted and scored on: title plus symptom, falling back to the summary. */
export const dedupText = (i: CheckInput): string => `${i.title} ${i.symptomOrEvidence || i.summary || ''}`;
export const fingerprintOf = (i: CheckInput): string => fingerprint(i.category, i.components?.[0] ?? '', dedupText(i));

/** Strong duplicate candidates in the target database (archived rows excluded, every status included). */
export function checkDuplicates(ctx: Ctx, raw: CheckInput, scope: Scope = 'project'): CheckResult {
  const input = cleanText(raw);
  const db = dbFor(ctx, scope);
  const fp = fingerprintOf(input);
  const mine = tokens(dedupText(input));
  const rows = new Map<string, { title: string; ext_text: string; fingerprint: string | null }>();
  for (const r of db.prepare(`SELECT ref, title, ext_text, fingerprint FROM entries
      WHERE category = ? AND fingerprint = ? AND archived_at IS NULL`).all(input.category, fp) as Record<string, string>[]) {
    rows.set(r.ref!, r as never);
  }
  const q = ftsQuery(dedupText(input));
  if (q) {
    for (const r of db.prepare(`SELECT e.ref, e.title, e.ext_text, e.fingerprint FROM entries_fts f JOIN entries e ON e.rid = f.rowid
        WHERE entries_fts MATCH ? AND e.category = ? AND e.archived_at IS NULL ORDER BY bm25(entries_fts) LIMIT 5`)
      .all(`{title ext_text} : (${q})`, input.category) as Record<string, string>[]) rows.set(r.ref!, r as never);
  }
  const candidates: Candidate[] = [];
  for (const [ref, r] of rows) {
    const score = jaccard(mine, tokens(`${r.title} ${r.ext_text}`));
    const match = r.fingerprint === fp;
    if (match || score >= STRONG) candidates.push({ ref, scope, score: Math.round(score * 1000) / 1000, fingerprint_match: match });
  }
  candidates.sort((a, b) => Number(b.fingerprint_match) - Number(a.fingerprint_match) || b.score - a.score);

  // Accepted risks this observation touches, by a shared component or a file inside the risk's path scope.
  const comps = input.components ?? [];
  // M1: files are root-relative when a project is open, as in search and retrieval.
  if (input.files && input.files.length > CAPS.files) throw new EkbError('VALIDATION', `files is over ${CAPS.files} items`);
  const files = (input.files ?? []).map((f) => (ctx.project ? relPathInside(ctx.project.loc.root, f) : f.replaceAll('\\', '/')));
  const risks = db.prepare(`SELECT id FROM entries WHERE category = 'risk' AND status = 'accepted' AND archived_at IS NULL`)
    .all() as { id: string }[];
  const matching_accepted_risks = risks.flatMap(({ id }) => {
    const risk = getEntry(db, id)!;
    const s = acceptedScope(db, id) ?? {};
    const riskComps = new Set([...risk.components, ...(s.components ?? [])]);
    const touches = comps.some((c) => riskComps.has(c))
      || (s.paths ?? []).some((g) => globHits(files, g));
    if (!touches) return [];
    const reasons = scopeViolations(s, { components: comps, paths: files, evidenceFingerprints: [], exploitation: false });
    return [{ ref: risk.ref, in_scope: reasons.length === 0, reasons }];
  });
  return { candidates, matching_accepted_risks };
}
