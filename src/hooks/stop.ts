// Claude Code Stop and SubagentStop hook (spec 10.2). Three advisory texts, never blocking, never looping (rulings F1, F18):
// the records left proposed without awaiting-owner (0.2.4, every project), a final message that asks the owner something
// without citing the record that tracks it (0.2.5, every project), and the opt-in reminder (stop_reminder: true).
// Silent on every error.
import fs from 'node:fs';

const REMINDER =
  'EKB: before you finish, record what should outlast this session: a finding or a lesson with ekb_create (after ekb_check), or a handoff (/ekb-handover) for unfinished work. Keep one open handoff: fold what is not done from every open or '
  + 'in_progress handoff into the new one, then supersede and archive the old ones. If there is nothing to record, stop.';
const UNRECORDED_ASK =
  'EKB: your reply asks the owner something but cites no record. Record it first (a decision left proposed, tagged '
  + 'awaiting-owner, or an open_issue) and cite its ref where you ask.';
const MAX = 500;
const REF_MAX = 8;

/** Refs only (no agent-written text): what is left proposed, and the two ways out. */
function strandedText(refs: string[]): string {
  const named = refs.length > REF_MAX ? `${refs.slice(0, REF_MAX).join(', ')} and ${refs.length - REF_MAX} more` : refs.join(', ');
  return `EKB: left proposed without the awaiting-owner tag: ${named}. If the owner decided one, move it with ekb_update `
    + 'transition_to, quoting the owner; if it waits for the owner, tag it awaiting-owner.';
}

try {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (input.stop_hook_active !== true && typeof input.cwd === 'string' && input.cwd !== '') {
    const { findProject } = await import('../project/discover.ts');
    const project = findProject(input.cwd);
    if (project) {
      const { withContext } = await import('../services/context.ts');
      const { strandedProposed } = await import('../services/review.ts');
      const refs = withContext(input.cwd, 'hook', (ctx) => strandedProposed(ctx).map((r) => r.ref));
      const { unrecordedOwnerAsk } = await import('./owner-ask.ts');
      const texts = [...(refs.length ? [strandedText(refs)] : []),
        ...(unrecordedOwnerAsk(input.last_assistant_message) ? [UNRECORDED_ASK] : []),
        ...(project.marker.stop_reminder === true ? [REMINDER] : [])];
      if (texts.length) {
        const hookEventName = input.hook_event_name === 'SubagentStop' ? 'SubagentStop' : 'Stop';
        process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext: texts.join('\n').slice(0, MAX) } }) + '\n');
      }
    }
  }
} catch {
  // Any error: say nothing, an error line would force a model turn at every stop.
}
process.exitCode = 0;
