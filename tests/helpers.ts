import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS_DIR, migrate } from '../src/db/migrate.ts';
import { openDb, openProjectDb } from '../src/db/open.ts';
import { nowIso } from '../src/db/time.ts';
import { findProject, initProject } from '../src/project/discover.ts';

export const GIT_ID = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid'];

export function git(dir: string, ...args: string[]): string {
  return execFileSync('git', [...GIT_ID, '-C', dir, ...args], { encoding: 'utf8' });
}

/** A temporary base folder; EKB_HOME is <base>/profile and CLAUDE_CONFIG_DIR is <base>/claude until cleanup. */
export function sandbox(o: { strict?: boolean; config?: boolean } = {}): {
  home: string;
  claude: string;
  mkdir(rel: string): string;
  gitInit(dir: string): void;
  cleanup(): void;
} {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ekb-')));
  const home = path.join(base, 'profile');
  const claude = path.join(base, 'claude');
  const prev = process.env.EKB_HOME;
  const prevClaude = process.env.CLAUDE_CONFIG_DIR;
  process.env.EKB_HOME = home;
  // No test asks GitHub for the newest release; the update tests turn it back on with an injected fetch.
  process.env.EKB_UPDATE_CHECK = 'off';
  process.env.CLAUDE_CONFIG_DIR = claude;
  // Every test runs as a strict computer unless it asks otherwise; config: false leaves the profile without a config.
  if (o.config !== false) {
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ strict: o.strict ?? true }));
  }
  // The hooks read strict from the user settings (ruling S1): none is strict, one without EKB's deny rules is simple.
  if (o.strict === false) {
    fs.mkdirSync(claude, { recursive: true });
    fs.writeFileSync(path.join(claude, 'settings.json'), '{}');
  }
  return {
    home,
    claude,
    mkdir(rel) {
      const p = path.join(base, rel);
      fs.mkdirSync(p, { recursive: true });
      return p;
    },
    gitInit(dir) {
      git(dir, 'init', '-q');
    },
    cleanup() {
      if (prev === undefined) delete process.env.EKB_HOME;
      else process.env.EKB_HOME = prev;
      if (prevClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevClaude;
      // A killed script's process can hold its folder for a moment on Windows.
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 40, retryDelay: 250 });
    },
  };
}

/**
 * Ruling S1: the hooks are strict when the user settings.json holds one of EKB's deny rules, and when it is missing or
 * cannot be read. config.json does not count. settings or config null: no such file.
 */
export const STRICT_CASES: { name: string; settings: string | null; config: string | null; strict: boolean }[] = [
  { name: 'deny rules present', settings: '{"permissions":{"deny":["Bash(rm *)","Bash(ekb review)"]}}', config: null, strict: true },
  { name: 'settings without the rules', settings: '{"permissions":{"deny":["Bash(rm *)"]}}', config: null, strict: false },
  { name: 'empty settings', settings: '{}', config: null, strict: false },
  { name: 'settings missing', settings: null, config: null, strict: true },
  { name: 'bad JSON', settings: '{ not json', config: null, strict: true },
  { name: 'settings null', settings: 'null', config: null, strict: true },
  { name: 'permissions not an object', settings: '{"permissions":5}', config: null, strict: true },
  { name: 'deny not an array', settings: '{"permissions":{"deny":"Bash(ekb review)"}}', config: null, strict: true },
  { name: 'upgrade: a key-less config.json and the rules', settings: '{"permissions":{"deny":["Bash(ekb review)"]}}',
    config: '{"global":{"enabled":true},"backup":{"copyTo":null}}', strict: true },
  { name: 'config.json says simple but the rules are there', settings: '{"permissions":{"deny":["Bash(ekb review)"]}}',
    config: '{"strict":false}', strict: true },
  { name: 'config.json says strict but the rules are not there', settings: '{}', config: '{"strict":true}', strict: false },
];

/** A sandbox (no files of its own) holding one STRICT_CASES state. */
export function strictCase(c: (typeof STRICT_CASES)[number]): ReturnType<typeof sandbox> {
  const sb = sandbox({ config: false });
  if (c.settings !== null) {
    fs.mkdirSync(sb.claude, { recursive: true });
    fs.writeFileSync(path.join(sb.claude, 'settings.json'), c.settings);
  }
  if (c.config !== null) {
    fs.mkdirSync(sb.home, { recursive: true });
    fs.writeFileSync(path.join(sb.home, 'config.json'), c.config);
  }
  return sb;
}

/** A project database at schema `version` (migrations 001..version only) with its meta row, closed. */
export function databaseAt(version: number, file: string, projectId: string, name: string): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ekb-v${version}-`));
  try {
    for (const f of fs.readdirSync(MIGRATIONS_DIR)) {
      const m = /^(\d{3})_.+\.sql$/.exec(f);
      if (m && Number(m[1]) <= version) fs.copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(dir, f));
    }
    const db = openDb(file);
    try {
      migrate(db, dir);
      db.prepare("INSERT INTO meta (id, scope, project_id, name, created_at) VALUES (1, 'project', ?, ?, ?)")
        .run(projectId, name, nowIso());
    } finally { db.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** A migrated project database inside a sandbox. */
export function tempDb(): { db: DatabaseSync; cleanup(): void } {
  const sb = sandbox();
  const dir = sb.mkdir('proj');
  sb.gitInit(dir);
  initProject(dir, { name: 'temp', db: 'profile' });
  const db = openProjectDb(findProject(dir)!);
  return { db, cleanup() { db.close(); sb.cleanup(); } };
}

/** A spawned hook in which the named service module cannot load. */
export function runWithoutModule(script: string[], module: string, input: object, env: NodeJS.ProcessEnv = process.env):
  { code: number | null; out: string; err: string } {
  const hooks = `import { registerHooks } from 'node:module';
registerHooks({ load(url, ctx, next) {
  if (url.endsWith('${module}')) throw new Error('simulated load failure');
  return next(url, ctx);
} });`;
  const r = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(hooks)}`, ...script],
    { input: JSON.stringify(input), encoding: 'utf8', env });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
