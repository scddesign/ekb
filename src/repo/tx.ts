import type { DatabaseSync } from 'node:sqlite';
import { EkbError, mapSqliteError } from './errors.ts';

export function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** BEGIN IMMEDIATE / COMMIT around fn; retries only BUSY, with jitter. */
export function withTx<T>(db: DatabaseSync, fn: () => T, opts: { retries?: number } = {}): T {
  if (db.isTransaction) {
    throw new EkbError('NESTED_TX', 'withTx called inside an open transaction', 'Run the work in the outer transaction instead.');
  }
  const retries = opts.retries ?? 3;
  for (let attempt = 0; ; attempt++) {
    try {
      db.exec('BEGIN IMMEDIATE');
      const out = fn();
      db.exec('COMMIT');
      return out;
    } catch (e) {
      if (db.isTransaction) db.exec('ROLLBACK');
      const err: EkbError = mapSqliteError(e);
      if (err.code !== 'BUSY' || attempt >= retries) throw err;
      sleep(50 + Math.random() * 100);
    }
  }
}
