import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Io } from '../../src/cli/io.ts';
import { runCli } from '../../src/cli/run.ts';
import { normPath } from '../../src/db/paths.ts';
import { claudePaths, entryPoint, MCP_ADD, MCP_REMOVE, SKILLS, skillPaths } from '../../src/install/claude.ts';
import { prune, readJsonFile, saveJsonFile } from '../../src/install/files.ts';

/**
 * An in-memory Io: output is collected. exec never runs a program: it records each call and plays `claude mcp add`
 * and `claude mcp remove` against the sandbox .claude.json; anything else fails with status 1.
 */
export function fakeIo(o: { cwd: string; packageRoot?: string }): Io & { stdout: string; stderr: string; calls: string[][] } {
  const io = {
    cwd: o.cwd,
    packageRoot: o.packageRoot ?? path.join(o.cwd, 'node_modules', 'ekb'),
    stdout: '',
    stderr: '',
    calls: [] as string[][],
    out(text: string) { io.stdout += `${text}\n`; },
    err(text: string) { io.stderr += `${text}\n`; },
    exec(file: string, args: string[]) {
      assertSandboxed();
      io.calls.push([file, ...args]);
      if (file === 'claude' && (isDeepStrictEqual(args, MCP_ADD) || isDeepStrictEqual(args, MCP_REMOVE))) {
        const f = readJsonFile(claudePaths().claudeJson);
        if (args[1] === 'add') f.data.mcpServers = { ...f.data.mcpServers, ekb: { type: 'stdio', command: 'ekb-mcp', args: [], env: {} } };
        else if (f.data.mcpServers) { delete f.data.mcpServers.ekb; prune(f.data, 'mcpServers'); }
        saveJsonFile(f);
        return { status: 0, stdout: '', stderr: '' };
      }
      return { status: 1, stdout: '', stderr: `fakeIo: unexpected ${file} ${args.join(' ')}` };
    },
  };
  return io;
}

/** The packaged skill of this repository: what an installed package would hold. */
export const SKILL_SOURCE = path.resolve(import.meta.dirname, '..', '..', 'skill', 'ekb-integrate', 'SKILL.md');

/** An installed copy for `io`: an empty dist/cli/main.js and the repository's skill file; returns the entry point. */
export function stubPackage(io: { packageRoot: string }): string {
  const entry = entryPoint(io.packageRoot);
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(entry, '');
  for (const name of SKILLS) {
    const { source } = skillPaths(io.packageRoot, name);
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.copyFileSync(path.resolve(SKILL_SOURCE, '..', '..', name, 'SKILL.md'), source);
  }
  return entry;
}

/** fakeIo.exec writes .claude.json: only inside a sandbox's CLAUDE_CONFIG_DIR, under the temp folder. */
function assertSandboxed(): void {
  const dir = process.env.CLAUDE_CONFIG_DIR;
  const tmp = normPath(fs.realpathSync.native(os.tmpdir()));
  if (!dir || !normPath(dir).startsWith(`${tmp}/`)) {
    throw new Error(`fakeIo.exec needs CLAUDE_CONFIG_DIR under ${tmp} (use sandbox()); it is ${dir ?? 'unset'}`);
  }
}

/** Runs one command in process; stdout and stderr are this call's output only. */
export async function cli(io: ReturnType<typeof fakeIo>, ...argv: string[]):
  Promise<{ code: number; stdout: string; stderr: string; json: () => any }> {
  const o = io.stdout.length;
  const e = io.stderr.length;
  const code = await runCli(argv, io);
  const stdout = io.stdout.slice(o);
  return { code, stdout, stderr: io.stderr.slice(e), json: () => JSON.parse(stdout) };
}

/**
 * Settings as the Phase 4a setup left them for `entry` (ruling 22): another hook beside each of its two groups, the
 * groups at indexes 1 and 0, and its 32 deny rules after one of the owner's.
 */
export function phase4a(entry: string) {
  return {
    hooks: {
      SessionStart: [{ matcher: 'startup', hooks: [{ type: 'command', command: 'node handover-reminder.js' }] }, {
        matcher: 'startup|clear|resume',
        hooks: [{ type: 'command', command: `node "${entry}" hook session-start`, timeout: 10, statusMessage: 'Checking EKB reviews...' }],
      }],
      PreToolUse: [{ matcher: 'Bash|PowerShell', hooks: [{ type: 'command', command: `node "${entry}" hook pre-tool-use`, timeout: 10 }] },
        { matcher: 'Write', hooks: [{ type: 'command', command: 'node check.js' }] }],
    },
    permissions: { allow: ['Bash(ls)'], deny: ['Bash(rm *)', ...RULES32] },
  };
}

/** Phase 4a's 32 deny rules, literally, in order. */
const RULES32 = ['Bash', 'PowerShell'].flatMap((t) => [
  ...['ekb', 'node *dist/cli/main.js', 'node *src/cli/main.ts'].flatMap((c) =>
    ['review', 'review *', 'archive *', 'restore *--replace-live*'].map((s) => `${c} ${s}`)),
  'ekb uninstall', 'ekb uninstall *', 'node *dist/cli/main.js uninstall*', 'node *src/cli/main.ts uninstall*',
].map((r) => `${t}(${r})`));
