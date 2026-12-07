#!/usr/bin/env node
// No static import (spec 12): for `ekb hook pre-tool-use` only the guard may load before its verdict.
const [command, event] = process.argv.slice(2);

if (command === 'hook' && event === 'pre-tool-use') {
  try {
    await import('../hooks/pre-tool-use.ts');
  } catch (e) {
    process.stderr.write('EKB guard: could not load; blocked. Reinstall ekb, or remove its PreToolUse hook from the Claude Code settings.\n');
    process.stderr.write(`EKB guard: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(2);
  }
} else if (command === 'hook' && event === 'session-start') {
  try {
    await import('../hooks/session-start.ts');
  } catch {
    process.exitCode = 0;
  }
} else if (command === 'hook' && event === 'post-tool-use') {
  try {
    await import('../hooks/post-tool-use.ts');
  } catch {
    process.exitCode = 0;
  }
} else if (command === 'hook' && event === 'subagent-start') {
  try {
    await import('../hooks/subagent-start.ts');
  } catch {
    process.exitCode = 0;
  }
} else if (command === 'hook' && event === 'stop') {
  try {
    await import('../hooks/stop.ts');
  } catch {
    process.exitCode = 0;
  }
} else if (command === 'hook') {
  process.stderr.write(`ekb: VALIDATION: unknown hook event: ${event ?? '(none)'}\nhint: usage: ekb hook session-start|pre-tool-use|post-tool-use|subagent-start|stop\n`);
  process.exitCode = 1;
} else {
  const { realIo } = await import('./io.ts');
  const { runCli } = await import('./run.ts');
  process.exitCode = await runCli(process.argv.slice(2), realIo());
}
