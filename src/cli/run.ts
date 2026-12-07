import path from 'node:path';
import { parseArgs } from 'node:util';
import { classifyError, EkbError, RETRYABLE } from '../repo/errors.ts';
import { type Ctx, type ContextOptions, withContext } from '../services/context.ts';
import { VERSION } from '../services/health.ts';
import { ADMIN } from './commands/admin.ts';
import { BACKUP } from './commands/backup.ts';
import { BROWSE } from './commands/browse.ts';
import { EXPORT } from './commands/export.ts';
import { GATE } from './commands/gate.ts';
import { INSTALL } from './commands/install.ts';
import { OWNER } from './commands/owner.ts';
import { READ } from './commands/read.ts';
import type { Io } from './io.ts';

export type Opts = Record<string, string | boolean | string[] | undefined>;
export type Invocation = { args: string[]; opts: Opts; cwd: string; io: Io };
export type Command = {
  /** One line, without the leading "ekb ". */
  usage: string;
  options?: Record<string, { type: 'string' | 'boolean'; multiple?: boolean }>;
  /** Returns the --json payload. */
  run(inv: Invocation): unknown | Promise<unknown>;
  /** Default: JSON.stringify(result, null, 2). */
  text?(result: unknown): string;
  /** Default: 0. */
  exit?(result: unknown): number;
};

// A function, not a constant: the command modules import this one, so the registry is read at call time.
const registry = (): Record<string, Command> => ({ ...ADMIN, ...READ, ...OWNER, ...BACKUP, ...EXPORT, ...INSTALL, ...GATE, ...BROWSE });

const usageHint = (cmd: Command): string => `usage: ekb ${cmd.usage}`;

/** Runs one ekb command; never throws. Exit codes (spec 9.2): 0 ok, 1 error, 3 database unavailable. */
export async function runCli(argv: string[], io: Io): Promise<number> {
  let json = false;
  let cmd: Command | undefined;
  try {
    let help = false;
    let version = false;
    let cwd = io.cwd;
    const rest: string[] = [];
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i]!;
      if (a === '--') { rest.push(...argv.slice(i)); break; }
      if (a === '--json') json = true;
      else if (a === '--help') help = true;
      else if (a === '--version') version = true;
      else if (a === '--cwd' || a.startsWith('--cwd=')) {
        const v = a === '--cwd' ? argv[++i] : a.slice('--cwd='.length);
        if (!v) throw new EkbError('VALIDATION', '--cwd needs a folder', 'usage: ekb <command> --cwd <dir>');
        cwd = path.resolve(io.cwd, v);
      } else rest.push(a);
    }
    if (version) { io.out(VERSION); return 0; }

    const commands = registry();
    const two = rest.slice(0, 2).join(' ');
    const name = Object.hasOwn(commands, two) ? two : rest[0];
    cmd = name !== undefined && Object.hasOwn(commands, name) ? commands[name] : undefined;
    if (help) {
      io.out(cmd ? usageHint(cmd) : Object.values(commands).map(usageHint).join('\n'));
      return 0;
    }
    if (!cmd) {
      throw new EkbError('VALIDATION', name === undefined ? 'no command given' : `unknown command: ${name}`, 'run ekb --help');
    }

    let parsed;
    try {
      parsed = parseArgs({ args: rest.slice(name!.split(' ').length), options: cmd.options ?? {}, strict: true, allowPositionals: true });
    } catch (e) {
      throw new EkbError('VALIDATION', (e as Error).message);
    }
    const result = await cmd.run({ args: parsed.positionals, opts: parsed.values as Opts, cwd, io });
    io.out(json ? JSON.stringify(result) : cmd.text ? cmd.text(result) : JSON.stringify(result, null, 2));
    return cmd.exit ? cmd.exit(result) : 0;
  } catch (e) {
    const err = classifyError(e, false);
    // A usage error names the command's usage line.
    const hint = err.hint ?? (err.code === 'VALIDATION' && cmd ? usageHint(cmd) : null);
    if (json) io.out(JSON.stringify({ error: { code: err.code, message: err.message, hint, retryable: RETRYABLE.has(err.code) } }));
    else {
      io.err(`ekb: ${err.code}: ${err.message}`);
      if (hint) io.err(`hint: ${hint}`);
    }
    return err.code === 'DB_UNAVAILABLE' ? 3 : 1;
  }
}

/** withContext on the cli channel; a failure while opening is classified as DB_UNAVAILABLE (M4). */
export function inContext<T>(cwd: string, fn: (ctx: Ctx) => T, opts?: ContextOptions): T {
  let opened = false;
  try {
    return withContext(cwd, 'cli', (ctx) => { opened = true; return fn(ctx); }, opts);
  } catch (e) {
    throw classifyError(e, !opened);
  }
}
