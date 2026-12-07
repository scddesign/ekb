import { constants, type DatabaseSync } from 'node:sqlite';

const C = constants;
const SCHEMA_CHANGES = new Set(Object.entries(C)
  .filter(([k]) => /^SQLITE_(CREATE|DROP)_/.test(k) || k === 'SQLITE_ALTER_TABLE' || k === 'SQLITE_ATTACH' || k === 'SQLITE_DETACH')
  .map(([, v]) => v));
// data_version is read-only; FTS5 queries it internally on every write to entries_fts.
const READ_PRAGMAS = new Set(['quick_check', 'integrity_check', 'data_version']);
const QUERY_ONLY_PRAGMAS = new Set(['journal_mode', 'schema_version']);

/**
 * Locks a connection down for untrusted callers (R-20): no approval writes (approvals are history since migration 003,
 * and no trigger writes them), no schema changes, no ATTACH/DETACH, and only read-only pragmas.
 */
export function harden(db: DatabaseSync): void {
  db.setAuthorizer((action, arg1, arg2) => {
    if (SCHEMA_CHANGES.has(action)) return C.SQLITE_DENY;
    if ((action === C.SQLITE_INSERT || action === C.SQLITE_UPDATE) && arg1?.toLowerCase() === 'approvals') {
      return C.SQLITE_DENY;
    }
    if (action === C.SQLITE_PRAGMA) {
      const name = arg1?.toLowerCase() ?? '';
      // schema_version and journal_mode with an argument would write; only their query form is allowed.
      return READ_PRAGMAS.has(name) || (QUERY_ONLY_PRAGMAS.has(name) && arg2 === null) ? C.SQLITE_OK : C.SQLITE_DENY;
    }
    return C.SQLITE_OK;
  });
}
