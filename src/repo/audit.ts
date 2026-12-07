import type { DatabaseSync } from 'node:sqlite';
import { nowIso } from '../db/time.ts';
import type { Channel } from './types.ts';

export type AuditInput = { actor: string; channel: Channel; entryId?: string | null; action: string; detail?: unknown };
export type AuditRow = { at: string; actor: string; channel: Channel; action: string; detail: unknown };

/** Appends one audit_events row; callers run it inside the write's transaction. */
export function writeAudit(db: DatabaseSync, a: AuditInput): void {
  db.prepare('INSERT INTO audit_events (at, actor, channel, entry_id, action, detail) VALUES (?, ?, ?, ?, ?, ?)')
    .run(nowIso(), a.actor, a.channel, a.entryId ?? null, a.action, JSON.stringify(a.detail ?? {}));
}

/** Audit rows for one entry, newest first. */
export function listAudit(db: DatabaseSync, entryId: string, limit = 50): AuditRow[] {
  const rows = db.prepare('SELECT at, actor, channel, action, detail FROM audit_events WHERE entry_id = ? ORDER BY id DESC LIMIT ?')
    .all(entryId, limit) as Record<string, unknown>[];
  return rows.map((r) => ({ at: r.at as string, actor: r.actor as string, channel: r.channel as Channel,
    action: r.action as string, detail: JSON.parse(r.detail as string) as unknown }));
}

export type AuditEventRow = { id: number; at: string; actor: string; channel: Channel; entry_id: string | null; action: string; detail: unknown };

/** Audit events, newest first, optionally for one entry and from a time on (since is an ISO-Z string). */
export function listAuditEvents(db: DatabaseSync, f: { entryId?: string; since?: string; limit: number }): AuditEventRow[] {
  const where: string[] = [];
  const p: (string | number)[] = [];
  if (f.entryId) { where.push('entry_id = ?'); p.push(f.entryId); }
  if (f.since) { where.push('at >= ?'); p.push(f.since); }
  const rows = db.prepare(`SELECT id, at, actor, channel, entry_id, action, detail FROM audit_events
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`).all(...p, f.limit) as Record<string, unknown>[];
  return rows.map((r) => ({ id: r.id as number, at: r.at as string, actor: r.actor as string, channel: r.channel as Channel,
    entry_id: r.entry_id as string | null, action: r.action as string, detail: JSON.parse(r.detail as string) as unknown }));
}
