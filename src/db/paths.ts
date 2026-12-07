import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EkbError } from '../repo/errors.ts';

/** resolve, forward slashes, lower-case on win32; for comparisons only. */
export function normPath(p: string): string {
  const s = path.resolve(p).replaceAll('\\', '/');
  return process.platform === 'win32' ? s.toLowerCase() : s;
}

export function profileDir(): string {
  const env = process.env;
  if (env.EKB_HOME) return env.EKB_HOME;
  if (process.platform === 'win32' && env.LOCALAPPDATA) return path.join(env.LOCALAPPDATA, 'ekb');
  if (env.XDG_DATA_HOME) return path.join(env.XDG_DATA_HOME, 'ekb');
  return path.join(os.homedir(), '.local', 'share', 'ekb');
}

export function globalDbPath(): string {
  return path.join(profileDir(), 'global.db');
}

const SYNC_PREFIXES = ['onedrive', 'dropbox', 'google drive', 'googledrive', 'icloud'];

export function isSyncedPath(p: string): boolean {
  const n = normPath(p);
  if (n.toLowerCase().split('/').some((seg) => SYNC_PREFIXES.some((s) => seg.startsWith(s)))) return true;
  for (const v of [process.env.OneDrive, process.env.OneDriveConsumer, process.env.OneDriveCommercial]) {
    if (!v) continue;
    const root = normPath(v);
    if (n === root || n.startsWith(root + '/')) return true;
  }
  return false;
}

/** Runs git in dir; returns the exit status, or null when git is missing. */
function gitStatus(dir: string, args: string[]): number | null {
  try {
    execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' });
    return 0;
  } catch (e) {
    const err = e as { status?: number | null; code?: string };
    return typeof err.status === 'number' ? err.status : null;
  }
}

function nearestExistingDir(p: string): string {
  let d = path.dirname(path.resolve(p));
  while (!fs.existsSync(d) && path.dirname(d) !== d) d = path.dirname(d);
  return d;
}

export function assertSafeDbPath(file: string, opts: { allowSynced?: boolean } = {}): void {
  const raw = file.replaceAll('\\', '/');
  if (raw.startsWith('//') || normPath(file).startsWith('//')) {
    throw new EkbError('UNSAFE_DB_PATH', `Database path is a network (UNC) path: ${file}`, 'Use a local disk path.');
  }
  if (!opts.allowSynced && isSyncedPath(file)) {
    throw new EkbError('UNSAFE_DB_PATH', `Database path is in a synced folder: ${file}`, 'Use db "profile" so the database lives outside the synced folder.');
  }
  const dir = nearestExistingDir(file);
  // Not in a work tree (or no git): nothing to check.
  if (gitStatus(dir, ['rev-parse', '--is-inside-work-tree']) !== 0) return;
  // check-ignore: 0 = ignored, 1 = not ignored.
  if (gitStatus(dir, ['check-ignore', '-q', path.resolve(file)]) !== 0) {
    throw new EkbError('UNSAFE_DB_PATH', `Git would track this database file: ${file}`, 'Add .ekb/ to .gitignore.');
  }
}

/** Where backups of a database live: <root>/.ekb/backups for a project, <profile>/backups/global for the global one. */
export function backupDir(target: { root: string } | 'global'): string {
  return target === 'global' ? path.join(profileDir(), 'backups', 'global') : path.join(target.root, '.ekb', 'backups');
}
