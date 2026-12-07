import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { initProject } from '../../src/project/discover.ts';
import { getEntry } from '../../src/repo/entries.ts';
import type { Check } from '../../src/services/checks.ts';
import { closeContext, type Ctx, openContext } from '../../src/services/context.ts';
import { createRecord, recordVerification, updateRecord } from '../../src/services/records.ts';
import { git, sandbox } from '../helpers.ts';

export const GATE = { unit: 'npm run test:unit', e2e: 'npm run test:e2e' };

/** A project on branch feature/x with one commit and GATE in its marker, under the temporary EKB_HOME. */
export async function withProject(fn: (ctx: Ctx, root: string) => Promise<void>, opts: { git?: boolean } = {}): Promise<void> {
  const sb = sandbox();
  try {
    const root = sb.mkdir('profile/proj');
    if (opts.git !== false) {
      sb.gitInit(root);
      git(root, 'checkout', '-q', '-b', 'feature/x');
      git(root, 'commit', '-q', '--allow-empty', '-m', 'init');
    }
    const loc = initProject(root, { name: 'pc', db: 'profile' });
    const file = path.join(loc.root, '.ekb', 'project.json');
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), gate: GATE }));
    const ctx = openContext(root, 'mcp');
    try { await fn(ctx, loc.root); } finally { closeContext(ctx); }
  } finally { sb.cleanup(); }
}

const rev = (ctx: Ctx, ref: string): number => getEntry(ctx.project!.db, ref)!.revision;

export function activePrecondition(ctx: Ctx, title: string, ext: Record<string, unknown>, appliesPaths: string[] = []): string {
  const { ref } = createRecord(ctx, { category: 'test_precondition', title, summary: 's', appliesPaths, ext });
  recordVerification(ctx, { ref, expectedRevision: rev(ctx, ref), method: 'manual', result: 'pass',
    evidence: { kind: 'test', ref: 'run-1', summary: 'ok' } });
  for (const s of ['verified', 'active']) updateRecord(ctx, { ref, expectedRevision: rev(ctx, ref), patch: {}, transitionTo: s, reason: s });
  assert.equal(getEntry(ctx.project!.db, ref)!.status, 'active');
  return ref;
}

/** scripts/tools/mark.cjs, which writes ran.txt when it runs; returns its check and the marker path. */
export function markScript(root: string): { check: Record<string, unknown>; marker: string } {
  const marker = path.join(root, 'ran.txt');
  const src = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');
`;
  fs.mkdirSync(path.join(root, 'scripts', 'tools'), { recursive: true });
  fs.writeFileSync(path.join(root, 'scripts', 'tools', 'mark.cjs'), src);
  const sha256 = crypto.createHash('sha256').update(src).digest('hex');
  return { check: { type: 'script', path: 'scripts/tools/mark.cjs', args: [], sha256 }, marker };
}

export const fileCheck = (p: string) => ({ type: 'file_exists', path: p });

/** scripts/tools/sleep-<ms>.cjs, which stays alive for ms; returns its check. */
export function sleepScript(root: string, ms: number): Check {
  const src = `setTimeout(() => {}, ${ms});\n`;
  fs.mkdirSync(path.join(root, 'scripts', 'tools'), { recursive: true });
  fs.writeFileSync(path.join(root, 'scripts', 'tools', `sleep-${ms}.cjs`), src);
  const sha256 = crypto.createHash('sha256').update(src).digest('hex');
  return { type: 'script', path: `scripts/tools/sleep-${ms}.cjs`, args: [], sha256 };
}
