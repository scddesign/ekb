import { execFileSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openProjectDb } from '../db/open.ts';
import { planProjectIntegration } from '../install/project.ts';
import { isSyncedPath, normPath, profileDir } from '../db/paths.ts';
import { EkbError } from '../repo/errors.ts';
import { rememberProject } from './known.ts';

export type ProjectMarker = {
  id: string;
  name: string;
  db: 'local' | 'profile';
  gate?: Record<string, string>;
  roles?: Record<string, string>;
  stop_reminder?: boolean;
  /** Regex sources for the project's own deploy commands; the ship warning matches them (ruling 12). */
  ship?: string[];
  /** Set by initProject force: a local database in a synced folder, accepted by the owner. */
  allow_synced?: boolean;
};
export type ProjectLocation = { root: string; marker: ProjectMarker; dbPath: string };

function git(cwd: string, args: string[]): string | null {
  try {
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 }).trim();
  } catch {
    return null;
  }
}

function gitOk(cwd: string, args: string[]): boolean {
  return git(cwd, args) !== null;
}

/** Main checkout when cwd is inside a git work tree, else null. */
function mainCheckout(cwd: string): string | null {
  if (git(cwd, ['rev-parse', '--is-inside-work-tree']) !== 'true') return null;
  const common = git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!common) return null;
  // Submodules and --separate-git-dir keep the common dir elsewhere.
  if (path.basename(common) !== '.git') {
    const top = git(cwd, ['rev-parse', '--show-toplevel']);
    return top ? path.resolve(top) : null;
  }
  return path.dirname(path.resolve(common));
}

/** The folder a project is made in: the main checkout when cwd is inside a git work tree, else cwd. */
export function startDir(cwd: string): string {
  return mainCheckout(cwd) ?? path.resolve(cwd);
}

const ID_RE = /^[a-z0-9]+(-[a-z0-9]+)*-[a-z2-7]{6}$/;

function readMarker(file: string): ProjectMarker {
  const bad = (why: string) => new EkbError('INVALID_MARKER', `Invalid project marker (${why}): ${file}`, `Fix or delete ${file}.`);
  let m: Partial<ProjectMarker> | null;
  try {
    m = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<ProjectMarker> | null;
  } catch {
    throw bad('unreadable JSON');
  }
  if (m === null || typeof m !== 'object') throw bad('not an object');
  if (typeof m.id !== 'string' || !ID_RE.test(m.id)) throw bad('bad id');
  if (typeof m.name !== 'string') throw bad('bad name');
  if (m.db !== 'local' && m.db !== 'profile') throw bad('bad db');
  if (m.allow_synced !== undefined && typeof m.allow_synced !== 'boolean') throw bad('bad allow_synced');
  return m as ProjectMarker;
}

function locate(root: string, marker: ProjectMarker): ProjectLocation {
  const dbPath = marker.db === 'profile'
    ? path.join(profileDir(), 'projects', marker.id, 'ekb.db')
    : path.join(root, '.ekb', 'ekb.db');
  return { root, marker, dbPath };
}

export function findProject(cwd: string, opts: { home?: string } = {}): ProjectLocation | null {
  return walkUp(cwd, 'project.json', opts.home);
}

function walkUp(cwd: string, name: string, homeDir?: string): ProjectLocation | null {
  const home = normPath(homeDir ?? os.homedir());
  let dir = startDir(cwd);
  for (;;) {
    const file = path.join(dir, '.ekb', name);
    if (fs.existsSync(file)) return locate(dir, readMarker(file));
    const parent = path.dirname(dir);
    if (parent === dir || normPath(dir) === home) return null;
    dir = parent;
  }
}

const B32 = 'abcdefghijklmnopqrstuvwxyz234567';

function newId(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'project';
  let r = '';
  for (let i = 0; i < 6; i++) r += B32[randomInt(32)];
  return `${slug}-${r}`;
}

export const RETIRED = 'project.retired.json';

/** A project `uninstall --project` retired: its marker renamed, its database kept (ruling 12). Found like an active one. */
export function findRetired(cwd: string): ProjectLocation | null {
  return walkUp(cwd, RETIRED);
}

export function initProject(
  cwd: string,
  opts: { name?: string; db?: 'local' | 'profile'; force?: boolean; id?: string; seed?: (db: DatabaseSync) => void },
): ProjectLocation {
  const root = startDir(cwd);
  const existing = findProject(root);
  if (existing) {
    throw new EkbError('ALREADY_INITIALIZED', `Project already initialized at ${existing.root}`);
  }
  const db = opts.db ?? (isSyncedPath(root) ? 'profile' : 'local');
  if (db === 'local' && isSyncedPath(root) && !opts.force) {
    throw new EkbError('UNSAFE_DB_PATH', `Folder is synced; a local database is unsafe: ${root}`, 'Use db "profile", or pass force.');
  }
  const name = opts.name ?? path.basename(root);
  if (opts.id !== undefined && !ID_RE.test(opts.id)) {
    throw new EkbError('VALIDATION', `project id is not valid: ${opts.id}`, 'Use lowercase words joined by hyphens, ending in a six-character suffix.');
  }
  const marker: ProjectMarker = { id: opts.id ?? newId(name), name, db };
  if (db === 'local' && isSyncedPath(root)) marker.allow_synced = true;

  const integration = planProjectIntegration(root);

  if (mainCheckout(root) !== null && !gitOk(root, ['check-ignore', '-q', '.ekb/ekb.db'])) {
    const gi = path.join(root, '.gitignore');
    const cur = fs.existsSync(gi) ? fs.readFileSync(gi, 'utf8') : '';
    fs.writeFileSync(gi, cur + (cur === '' || cur.endsWith('\n') ? '' : '\n') + '.ekb/\n');
  }
  fs.mkdirSync(path.join(root, '.ekb'), { recursive: true });
  const loc = locate(root, marker);
  // The database first, the marker last: a failed create leaves no marker, and a failure after the database was
  // created removes it, so a retry (with a new id) does not meet it as PROJECT_MISMATCH (M4).
  const had = fs.existsSync(loc.dbPath);
  try {
    const handle = openProjectDb(loc);
    try { opts.seed?.(handle); } finally { handle.close(); }
    integration.apply();
    fs.writeFileSync(path.join(root, '.ekb', 'project.json'), JSON.stringify(marker, null, 2) + '\n');
  } catch (e) {
    if (!had) for (const sfx of ['', '-wal', '-shm']) fs.rmSync(loc.dbPath + sfx, { force: true });
    throw e;
  }
  return loc;
}

/** Ruling 11: init is a re-run in a project. An active one is brought to the current form; a retired one comes back first. */
export function ensureProject(
  cwd: string,
  opts: { name?: string; db?: 'local' | 'profile'; force?: boolean; id?: string; seed?: (db: DatabaseSync) => void },
): { loc: ProjectLocation; state: 'created' | 'reactivated' | 'existing' } {
  const active = findProject(cwd);
  const retired = active ? null : findRetired(cwd);
  const loc = active ?? retired;
  if (!loc) {
    const made = initProject(cwd, opts);
    rememberProject(made);
    return { loc: made, state: 'created' };
  }
  const plan = planProjectIntegration(loc.root);
  if (retired) fs.renameSync(path.join(loc.root, '.ekb', RETIRED), path.join(loc.root, '.ekb', 'project.json'));
  plan.apply();
  rememberProject(loc);
  return { loc, state: retired ? 'reactivated' : 'existing' };
}
