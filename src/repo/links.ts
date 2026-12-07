import type { DatabaseSync } from 'node:sqlite';
import { nowIso } from '../db/time.ts';
import { writeAudit } from './audit.ts';
import { EkbError } from './errors.ts';
import type { Channel } from './types.ts';

export type LinkInput = { fromId: string; toId?: string; toGlobalId?: string; type: string; note?: string; actor: string };
export type Link = { direction: 'out' | 'in'; otherId: string | null; otherGlobalId: string | null; type: string; note: string | null };

/** Inserts one relationship and its audit row; the caller owns the transaction. */
export function addLinkIn(db: DatabaseSync, l: LinkInput, channel: Channel): void {
  if (!db.isTransaction) throw new EkbError('DB_ERROR', 'no transaction');
  if ((l.toId === undefined) === (l.toGlobalId === undefined)) {
    throw new EkbError('VALIDATION', 'a link needs exactly one of toId and toGlobalId');
  }
  // The schema's UNIQUE never fires (one target column is always NULL), so duplicates are skipped here.
  const dup = db.prepare('SELECT 1 FROM relationships WHERE from_id = ? AND type = ? AND to_id IS ? AND to_global_id IS ?')
    .get(l.fromId, l.type, l.toId ?? null, l.toGlobalId ?? null);
  if (dup) return;
  db.prepare('INSERT INTO relationships (from_id, to_id, to_global_id, type, note, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(l.fromId, l.toId ?? null, l.toGlobalId ?? null, l.type, l.note ?? null, l.actor, nowIso());
  writeAudit(db, { actor: l.actor, channel, entryId: l.fromId, action: 'link',
    detail: { to_id: l.toId ?? null, to_global_id: l.toGlobalId ?? null, type: l.type } });
}

export function listLinks(db: DatabaseSync, entryId: string): Link[] {
  return db.prepare(`
    SELECT 'out' AS direction, to_id AS otherId, to_global_id AS otherGlobalId, type, note, created_at, rowid AS r
      FROM relationships WHERE from_id = ?
    UNION ALL
    SELECT 'in', from_id, NULL, type, note, created_at, rowid FROM relationships WHERE to_id = ?
    ORDER BY created_at, r`).all(entryId, entryId)
    .map((r) => ({ direction: r.direction, otherId: r.otherId, otherGlobalId: r.otherGlobalId, type: r.type, note: r.note }) as Link);
}
