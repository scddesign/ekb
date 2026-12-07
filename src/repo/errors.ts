export class EkbError extends Error {
  code: string;
  hint?: string;
  details?: unknown;
  constructor(code: string, message?: string, hint?: string, details?: unknown) {
    super(message ?? code);
    this.name = 'EkbError';
    this.code = code;
    if (hint !== undefined) this.hint = hint;
    if (details !== undefined) this.details = details;
  }
}

/** Maps a SQLite or trigger error to an EkbError; an EkbError passes through unchanged. */
export function mapSqliteError(e: unknown): EkbError {
  if (e instanceof EkbError) return e;
  const msg = e instanceof Error ? e.message : String(e);
  const errcode = (e as { errcode?: unknown } | null)?.errcode;
  const trig = /^EKB:([A-Z_]+):/.exec(msg);
  if (trig) return new EkbError(trig[1] === 'REVISION' ? 'STALE_REVISION' : trig[1]!, msg);
  if (typeof errcode === 'number' && ((errcode & 0xff) === 5 || (errcode & 0xff) === 6)) return new EkbError('BUSY', msg);
  if (msg.includes('UNIQUE constraint failed')) return new EkbError('CONFLICT', msg);
  if (msg.includes('FOREIGN KEY constraint failed')) return new EkbError('VALIDATION', msg);
  return new EkbError('DB_ERROR', msg);
}

export const RETRYABLE: ReadonlySet<string> = new Set(['BUSY', 'DB_UNAVAILABLE']);

/**
 * M4 by code: while opening, anything that is not the caller's fault (a non-EkbError, DB_ERROR, INVALID_MARKER,
 * CONFIG_INVALID, any MIGRATION_*) is DB_UNAVAILABLE, keeping message and hint. The caller's own VALIDATION stays.
 */
export function classifyError(e: unknown, opening: boolean): EkbError {
  const err = mapSqliteError(e);
  const fault = !(e instanceof EkbError) || err.code === 'DB_ERROR' || err.code === 'INVALID_MARKER'
    || err.code === 'CONFIG_INVALID' || err.code.startsWith('MIGRATION_');
  return opening && fault ? new EkbError('DB_UNAVAILABLE', err.message, err.hint) : err;
}
