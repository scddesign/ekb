import { type ChildProcess, execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { parseEnv, promisify } from 'node:util';
import { privateOrLoopback } from './extSchemas.ts';
import { REGEX_MS, regexTest } from './patterns.ts';
import { relPathInside } from './validate.ts';

/** Mirrors CheckSchema in extSchemas.ts (its inferred type is loose because of a cast). */
export type Check =
  | { type: 'env_equals'; var: string; value: string; envFile?: string }
  | { type: 'env_matches'; var: string; regex: string; envFile?: string }
  | { type: 'env_absent'; var: string; envFile?: string }
  | { type: 'tcp_listening' | 'tcp_closed'; host: string; port: number }
  | { type: 'file_exists'; path: string }
  | { type: 'git_branch_matches'; regex: string }
  | { type: 'process_absent'; image: string }
  | { type: 'script'; path: string; args: string[]; sha256: string };

export type CheckResult = { pass: boolean; detail: string };

const run = promisify(execFile);
export const LIMITS = { scriptMs: 10_000, killGraceMs: 1_000, execMs: 9_000, regexMs: REGEX_MS };
const TCP_TIMEOUT_MS = 1_000;

const ESCAPE = 'path escapes the project';
const TOOLS_ONLY = 'script must be under scripts/tools/';

const within = (dir: string, p: string): boolean => {
  const r = path.relative(dir, p);
  return r !== '' && !r.startsWith('..') && !path.isAbsolute(r);
};

/** A repo path, symlinks resolved when it exists; null when it escapes realpath(root) (ruling T7d). */
function resolveInside(root: string, p: string): string | null {
  const file = path.join(root, relPathInside(root, p));
  if (!fs.existsSync(file)) return file;
  const real = fs.realpathSync(file);
  return within(fs.realpathSync(root), real) ? real : null;
}

/** process.env overlaid with envFile, or a failed result. Values never reach a detail string. */
function envFor(root: string, envFile: string | undefined): NodeJS.ProcessEnv | CheckResult {
  if (envFile === undefined) return process.env;
  const file = resolveInside(root, envFile);
  if (file === null) return { pass: false, detail: ESCAPE };
  if (!fs.existsSync(file)) return { pass: false, detail: `env file not found: ${envFile}` };
  return { ...process.env, ...parseEnv(fs.readFileSync(file, 'utf8')) };
}

function tcp(host: string, port: number): Promise<'connected' | 'refused' | 'timeout' | string> {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (r: string): void => { s.destroy(); resolve(r); };
    s.setTimeout(TCP_TIMEOUT_MS, () => done('timeout'));
    s.once('connect', () => done('connected'));
    s.once('error', (e: NodeJS.ErrnoException) => done(e.code === 'ECONNREFUSED' ? 'refused' : e.message));
  });
}

const execOpts = (limits: typeof LIMITS) => ({ windowsHide: true, timeout: limits.execMs, killSignal: 'SIGKILL' as const });

/** System tools are named by absolute path: a bare name would resolve from the current folder first on Windows. */
const system32 = (...p: string[]): string => path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', ...p);
export const POWERSHELL = (): string => system32('WindowsPowerShell', 'v1.0', 'powershell.exe');

/** Stops a script and everything it started: taskkill /T on Windows, the process group elsewhere. */
function killTree(child: ChildProcess, signal: 'SIGTERM' | 'SIGKILL'): void {
  if (child.pid === undefined) return;
  if (process.platform === 'win32') {
    // taskkill can take seconds to start and walk the tree, so the caller does not wait for it; the grace
    // period's last resort is child.kill(), which ends the script itself at once.
    if (signal === 'SIGTERM') execFile(system32('taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
    else child.kill('SIGKILL');
    return;
  }
  try { process.kill(-child.pid, signal); } catch { child.kill(signal); }
}

async function processRunning(image: string, limits: typeof LIMITS): Promise<boolean> {
  if (process.platform === 'win32') {
    // The image never reaches the command line: the listing is read and compared here.
    const { stdout } = await run(POWERSHELL(), ['-NoProfile', '-NonInteractive', '-Command', '(Get-Process).ProcessName'], execOpts(limits));
    const want = image.replace(/\.exe$/i, '').toLowerCase();
    return stdout.split(/\r?\n/).some((line) => line.trim().toLowerCase() === want);
  }
  try {
    await run('pgrep', ['-x', '--', image], execOpts(limits));
    return true;
  } catch (e) {
    if ((e as { code?: unknown }).code === 1) return false;
    throw e;
  }
}

async function script(root: string, c: Extract<Check, { type: 'script' }>, limits: typeof LIMITS): Promise<CheckResult> {
  const rel = relPathInside(root, c.path);
  if (!rel.startsWith('scripts/tools/')) return { pass: false, detail: TOOLS_ONLY };
  // The tools folder itself is not resolved: a junctioned scripts/tools pointing elsewhere is refused too.
  const real = fs.realpathSync(path.join(root, rel));
  if (!within(path.join(fs.realpathSync(root), 'scripts', 'tools'), real)) return { pass: false, detail: TOOLS_ONLY };
  const sha = crypto.createHash('sha256').update(fs.readFileSync(real)).digest('hex');
  if (sha !== c.sha256.toLowerCase()) return { pass: false, detail: 'sha256 mismatch' };
  // stdio ignored: output can neither fill a buffer nor leak into detail, which only ever names exit, signal or timeout.
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [real, ...(c.args ?? [])], { cwd: root, env: process.env, stdio: 'ignore', windowsHide: true, detached: process.platform !== 'win32' });
    let timedOut = false;
    let grace: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child, 'SIGTERM');
      // A script that ignores the first signal is killed outright; the result does not wait for it to close.
      grace = setTimeout(() => { killTree(child, 'SIGKILL'); resolve({ pass: false, detail: 'timeout' }); }, limits.killGraceMs);
    }, limits.scriptMs);
    child.once('error', () => { clearTimeout(timer); clearTimeout(grace); resolve({ pass: false, detail: 'script failed to start' }); });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      clearTimeout(grace);
      if (timedOut) resolve({ pass: false, detail: 'timeout' });
      else if (code === 0) resolve({ pass: true, detail: 'exit 0' });
      else resolve({ pass: false, detail: code !== null ? `exit ${code}` : `signal ${signal}` });
    });
  });
}

async function evaluate(root: string, c: Check, limits: typeof LIMITS): Promise<CheckResult> {
  switch (c.type) {
    case 'env_equals':
    case 'env_matches':
    case 'env_absent': {
      const env = envFor(root, c.envFile);
      if (typeof env.pass === 'boolean') return env as CheckResult;
      const v = (env as NodeJS.ProcessEnv)[c.var];
      if (c.type === 'env_absent') return v === undefined ? { pass: true, detail: `${c.var} is absent` } : { pass: false, detail: `${c.var} is set` };
      if (v === undefined) return { pass: false, detail: `${c.var} is not set` };
      const ok = c.type === 'env_equals' ? v === c.value : regexTest(c.regex, v, limits.regexMs);
      return { pass: ok, detail: ok ? `${c.var} matches` : `${c.var} does not match` };
    }
    case 'tcp_listening':
    case 'tcp_closed': {
      if (!privateOrLoopback(c.host)) return { pass: false, detail: 'host must be loopback or private' };
      const r = await tcp(c.host, c.port);
      const where = `${c.host}:${c.port}`;
      if (r === 'timeout') return { pass: false, detail: 'timeout' };
      if (r === 'connected') return { pass: c.type === 'tcp_listening', detail: `${where} is listening` };
      if (r === 'refused') return { pass: c.type === 'tcp_closed', detail: `${where} is closed` };
      return { pass: false, detail: r };
    }
    case 'file_exists': {
      const file = resolveInside(root, c.path);
      if (file === null) return { pass: false, detail: ESCAPE };
      const ok = fs.existsSync(file);
      return { pass: ok, detail: `${c.path} ${ok ? 'exists' : 'does not exist'}` };
    }
    case 'git_branch_matches': {
      const { stdout } = await run('git', ['-C', root, 'symbolic-ref', '--short', 'HEAD'], execOpts(limits));
      const branch = stdout.trim();
      const ok = regexTest(c.regex, branch, limits.regexMs);
      return { pass: ok, detail: `branch ${branch} ${ok ? 'matches' : 'does not match'}` };
    }
    case 'process_absent': {
      const running = await processRunning(c.image, limits);
      return { pass: !running, detail: `${c.image} is ${running ? 'running' : 'not running'}` };
    }
    case 'script':
      return script(root, c, limits);
    default:
      return { pass: false, detail: `unknown check type: ${(c as { type: unknown }).type}` };
  }
}

/**
 * Evaluates one closed-set check. Never throws: any error becomes {pass:false, detail}.
 * A script check runs when its file is under scripts/tools/ and its sha256 matches (design: no approval binding).
 */
export async function evaluateCheck(root: string, check: Check, limits: typeof LIMITS = LIMITS): Promise<CheckResult> {
  try {
    return await evaluate(root, check, limits);
  } catch (e) {
    if ((e as { code?: unknown }).code === 'REGEX_TIMEOUT') return { pass: false, detail: 'regex timeout' };
    if ((e as { killed?: unknown }).killed === true) return { pass: false, detail: 'timeout' };
    return { pass: false, detail: e instanceof Error ? e.message : String(e) };
  }
}
