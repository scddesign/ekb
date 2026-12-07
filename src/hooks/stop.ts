// Claude Code Stop and SubagentStop hook: an opt-in reminder to record what should outlast the session (spec 10.2).
// Silent on every error and unless the project marker has stop_reminder: true; never blocks, never loops (rulings F1, F18).
import fs from 'node:fs';

const REMINDER =
  'EKB: before you finish, record what should outlast this session: a finding or a lesson with ekb_create (after ekb_check), or a handoff (category handoff) for unfinished work. If there is nothing to record, stop.';

try {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (input.stop_hook_active !== true && typeof input.cwd === 'string' && input.cwd !== '') {
    const { findProject } = await import('../project/discover.ts');
    if (findProject(input.cwd)?.marker.stop_reminder === true) {
      const hookEventName = input.hook_event_name === 'SubagentStop' ? 'SubagentStop' : 'Stop';
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext: REMINDER } }) + '\n');
    }
  }
} catch {
  // Any error: say nothing, an error line would force a model turn at every stop.
}
process.exitCode = 0;
