// Claude Code PreToolUse hook for the Bash and PowerShell tools (ruling 11: one script). In strict mode the owner guard
// runs first; exit 2 blocks the call and feeds stderr to the agent. Input it cannot read blocks too. Only the guard loads before
// the verdict: any other module that failed to load would turn a deny into exit 1, which does not block (I5).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { guardReason, type Mode, TOO_LONG } from './owner-guard.ts';

// Simple mode (ruling S1: the user settings hold none of EKB's deny rules) runs no guard and no ship warning; the gate
// runs in both. strict.ts loads lazily, and a failure to load or evaluate it is strict, so nothing here can turn a deny
// into exit 1.
let strict = true;
try {
  strict = (await import('../install/strict.ts')).strictMode();
} catch {
  strict = true;
}

let command: unknown;
let cwd = process.cwd();
let mode: Mode | undefined;
let sessionId: string | undefined;
try {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  command = input.tool_input.command;
  if (typeof input.cwd === 'string') cwd = input.cwd;
  if (typeof input.session_id === 'string') sessionId = input.session_id;
  mode = input.tool_name === 'PowerShell' ? 'ps' : input.tool_name === 'Bash' ? 'bash' : undefined;
} catch {
  command = undefined;
}
if (typeof command !== 'string') {
  // Simple mode: no guard to block, and no command for the gate to match.
  if (!strict) process.exit(0);
  process.stderr.write('EKB guard: cannot read the hook input; blocked.\n');
  process.exit(2);
}
let reason: string | null;
try {
  reason = strict ? guardReason(command, cwd, mode) : null;
} catch {
  process.stderr.write('EKB guard: the guard failed on this command; blocked.\n');
  process.exit(2);
}
if (reason === TOO_LONG) {
  process.stderr.write('EKB guard: command too long to check; split it.\n');
  process.exit(2);
}
if (reason !== null) {
  process.stderr.write(`EKB: agents do not run this EKB command from a shell (${reason}). Use the EKB MCP tools; `
    + 'ekb_review marks a record agent-reviewed. Only the owner runs it, with ! at the Claude Code prompt. '
    + 'Do not retry or work around this. If you were only searching for the word ekb, use the Grep tool.\n');
  process.exit(2);
}

// Everything below runs after the guard's verdict. With onFailure "block" a crash, an exit other than 0 or 2, or bad
// JSON would block every shell call (ruling F5), so all of it sits in catches and stdout is empty or one JSON line.
// Service code loads lazily: a module that fails to load must not turn a deny into exit 1.
let found: import('../project/discover.ts').ProjectLocation | null | Error;
try {
  const { findProject } = await import('../project/discover.ts');
  found = findProject(cwd);
} catch (e) {
  found = e instanceof Error ? e : new Error(String(e));
}

// The gate (spec 10.2): a deny is exit 0 with permissionDecision deny, never allow. In a gated project any failure after
// a match denies; outside one, without a gate (ruling F12) or without a match it prints nothing. Exit 2 stays the guard's.
const GATE_DEADLINE_MS = 20_000;
const deny = (text: string): Promise<never> => new Promise(() => {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: {
    hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: text.slice(0, 1_500) } }) + '\n',
  () => process.exit(0));
});
const shown = async (s: string, max: number): Promise<string> => {
  try {
    const { escapeForDisplay } = await import('../services/validate.ts');
    return escapeForDisplay(s).slice(0, max);
  } catch {
    return s.replace(/[^\x20-\x7e]/g, '?').slice(0, max);
  }
};
const gate: unknown = found instanceof Error ? undefined : found?.marker.gate;
if (found && !(found instanceof Error) && typeof gate === 'object' && gate !== null && !Array.isArray(gate)
  && Object.keys(gate).length > 0) {
  const loc = found;
  try {
    const { suiteForCommand } = await import('../services/patterns.ts');
    const suite = suiteForCommand(loc.marker, command);
    if (suite !== null) {
      // Final review I3: a marker this computer did not init (a cloned repository) never runs its database's checks;
      // the call is denied, so a real project cloned elsewhere is never silently ungated.
      const { knownProjects } = await import('../project/known.ts');
      const { normPath } = await import('../db/paths.ts');
      if (!knownProjects().some((p) => p.id === loc.marker.id && normPath(p.root) === normPath(loc.root))) {
        await deny(`EKB gate: the project at ${await shown(loc.root, 300)} is not initialized on this computer, so the command `
          + 'was blocked and none of its checks were run. Tell the user; only the owner can allow it, by running ekb init in '
          + 'that folder.');
      }
      const { gateText, runGate } = await import('../services/gate.ts');
      const env = Number(process.env.EKB_GATE_DEADLINE_MS);
      const ms = env > 0 && env < GATE_DEADLINE_MS ? env : GATE_DEADLINE_MS;
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<'late'>((resolve) => { timer = setTimeout(() => resolve('late'), ms); });
      const r = await Promise.race([runGate(loc, suite, { command, channel: 'hook', sessionId }), late])
        .finally(() => clearTimeout(timer));
      if (r === 'late') {
        await deny(`EKB gate: checking the preconditions of suite ${await shown(suite, 40)} took more than ${ms / 1000} s, `
          + 'so the command was blocked. A check may be hanging; ekb_preconditions with evaluate shows each one.');
      } else if (r.decision === 'blocked') {
        await deny(gateText(r));
      }
    }
  } catch (e) {
    await deny(`EKB gate: could not check the preconditions (${await shown(e instanceof Error ? e.message : String(e), 300)}), `
      + 'so the command was blocked. Fix the cause or tell the user; rewording the command does not help.');
  }
}

// Simple mode: no ship warning.
if (!strict) process.exit(0);

// Ship warning: advisory only. Whatever happens here, the exit code stays 0 and no permission decision is made.
const emit = (text: string): void => {
  process.stdout.write(JSON.stringify({
    systemMessage: text, hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: text },
  }) + '\n');
};
const branch = (): string | null => {
  try {
    return execFileSync('git', ['-C', cwd, 'symbolic-ref', '--short', 'HEAD'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 }).trim();
  } catch {
    return null;
  }
};
// A marker or database problem is reported only for a ship command, never on every command.
const ps = mode === 'ps';
let builtin = false;
try {
  const { isShipCommand } = await import('./ship.ts');
  builtin = isShipCommand(command, { branch, ps });
  if (found instanceof Error) throw found;
  const marker = found?.marker;
  if (marker && (builtin || isShipCommand(command, { branch, ps, extra: marker.ship }))) {
    const { withContext } = await import('../services/context.ts');
    const { reminderText, reviewLists } = await import('../services/review.ts');
    const text = withContext(cwd, 'hook', (ctx) => reminderText('ship', reviewLists(ctx)));
    if (text !== null) emit(text);
  }
} catch (e) {
  // Ruling F6 (final review M1): escaped and cut to 300.
  if (builtin) emit(`EKB unavailable: ${await shown(e instanceof Error ? e.message : String(e), 300)}; review state was not checked before this command.`);
}
process.exitCode = 0;
