import { spawnSync } from 'node:child_process';
import path from 'node:path';

/** Everything the CLI needs from the process; tests pass a fake one. out and err write one line each. */
export type Io = {
  cwd: string;
  /** The folder of the running package (two above this file). */
  packageRoot: string;
  out(text: string): void;
  err(text: string): void;
  /** Runs a program and waits; the arguments are constants, never user input. */
  exec(file: string, args: string[]): { status: number | null; stdout: string; stderr: string };
};

/** timeoutMs bounds each exec, so a hung `claude mcp add` cannot hang setup. */
export function realIo(timeoutMs = 60_000): Io {
  return {
    cwd: process.cwd(),
    packageRoot: path.resolve(import.meta.dirname, '..', '..'),
    out: (text) => { process.stdout.write(`${text}\n`); },
    err: (text) => { process.stderr.write(`${text}\n`); },
    exec: (file, args) => {
      // A .cmd shim (claude on Windows) starts only through the shell; one string, as Node wants with shell (DEP0190).
      const opts = { encoding: 'utf8', timeout: timeoutMs } as const;
      const r = process.platform === 'win32'
        ? spawnSync([file, ...args].join(' '), { ...opts, shell: true })
        : spawnSync(file, args, opts);
      if ((r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') {
        return { status: null, stdout: r.stdout ?? '', stderr: `${[file, ...args].join(' ')} timed out after ${timeoutMs / 1000} s` };
      }
      return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr || (r.error?.message ?? '') };
    },
  };
}
