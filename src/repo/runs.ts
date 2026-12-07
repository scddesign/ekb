import type { DatabaseSync } from 'node:sqlite';
import { writeAudit } from './audit.ts';
import { EkbError } from './errors.ts';
import type { Channel } from './types.ts';

export type RunRow = {
  id: string; kind: string; suite: string | null; command: string | null; session_id: string | null;
  git_branch: string | null; git_commit: string | null; started_at: string; finished_at: string | null;
  result: string | null; precondition_results: string; failure_class: string | null; summary: string | null;
};

/** Inserts one workflow_runs row and its audit row (action 'run'); needs the caller's transaction. */
export function insertRunIn(db: DatabaseSync, row: RunRow, actor: string, channel: Channel, relatedRefs: string[] = [],
  detail: Record<string, unknown> = {}): void {
  if (!db.isTransaction) throw new EkbError('DB_ERROR', 'no transaction', 'Call this inside withTx.');
  const cols = Object.keys(row);
  db.prepare(`INSERT INTO workflow_runs (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`)
    .run(...(Object.values(row) as (string | null)[]));
  writeAudit(db, { actor, channel, action: 'run',
    detail: { run_id: row.id, kind: row.kind, result: row.result, related_refs: relatedRefs, ...detail } });
}
