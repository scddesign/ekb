import path from 'node:path';
import { verifyBackup } from '../../db/backup.ts';
import { classifyError, EkbError } from '../../repo/errors.ts';
import { backupNow, locateTarget, replaceLive, resolveTarget, restoreBackup, type Target } from '../../services/backup.ts';
import { readMachineConfig } from '../../services/context.ts';
import type { Command } from '../run.ts';

export const BACKUP: Record<string, Command> = {
  backup: {
    usage: 'backup [--to <dir>] [--global]',
    options: { to: { type: 'string' }, global: { type: 'boolean' } },
    run: ({ opts, cwd }) => {
      const scope = opts.global === true ? 'global' : 'project';
      // T8c: a bad marker or machine config is DB_UNAVAILABLE (exit 3), as when inContext opens a database.
      try {
        resolveTarget(cwd, scope);
        readMachineConfig();
      } catch (e) {
        throw classifyError(e, true);
      }
      return backupNow(cwd, { scope, ...(typeof opts.to === 'string' ? { to: path.resolve(cwd, opts.to) } : {}) });
    },
  },
  'backup verify': {
    usage: 'backup verify <file>',
    run: ({ args, cwd }) => {
      if (args[0] === undefined) throw new EkbError('VALIDATION', 'a backup file is required');
      const r = verifyBackup(path.resolve(cwd, args[0]));
      if (!r.ok) throw new EkbError('BACKUP_INVALID', r.problems.join('; '));
      return r;
    },
  },
  // Both forms verify the restored copy and throw BACKUP_INVALID when it fails (ruling 7).
  restore: {
    usage: 'restore <file> (--to <path> | --replace-live) [--global]',
    options: { to: { type: 'string' }, 'replace-live': { type: 'boolean' }, global: { type: 'boolean' } },
    run: ({ args, opts, cwd, io }) => {
      const replace = opts['replace-live'] === true;
      if (args[0] === undefined || replace === (typeof opts.to === 'string')) {
        throw new EkbError('VALIDATION', 'a backup file and exactly one of --to or --replace-live are required');
      }
      const file = path.resolve(cwd, args[0]);
      if (!replace) return restoreBackup(file, path.resolve(cwd, opts.to as string));
      // Ruling O1: one step, run by the owner with ! (agents are blocked by the PreToolUse guard); it says what it replaces.
      const scope = opts.global === true ? 'global' : 'project';
      let t: Target;
      try {
        t = locateTarget(cwd, scope);
        readMachineConfig();
      } catch (e) {
        throw classifyError(e, true);
      }
      io.err(`Restore ${file} over ${t.dbPath}; the current database is kept beside it as ${path.basename(t.dbPath)}.replaced-<time>.`);
      return replaceLive(cwd, file, scope);
    },
  },
};
