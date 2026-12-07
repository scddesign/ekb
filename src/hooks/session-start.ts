// Claude Code SessionStart hook: gives the agent a status line and the owner what awaits review, on every source. Always exits 0.
import fs from 'node:fs';

const BUDGET = 1500;

/** The agent gets the status line and the owner's text; the owner gets his own text, except after a compaction (ruling 18). */
const emit = (agent: string, owner: string, source: unknown): void => {
  const out: Record<string, unknown> = {};
  if (owner !== '' && source !== 'compact') out.systemMessage = owner.slice(0, BUDGET);
  if (agent !== '') out.hookSpecificOutput = { hookEventName: 'SessionStart', additionalContext: agent.slice(0, BUDGET) };
  if (Object.keys(out).length) process.stdout.write(JSON.stringify(out) + '\n');
};

try {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  const cwd: unknown = input.cwd;
  if (typeof cwd === 'string' && cwd !== '') {
    try {
      const { findProject } = await import('../project/discover.ts');
      if (findProject(cwd)) {
        const { reviewDue } = await import('../services/admin.ts');
        const { statusLine } = await import('../services/briefing.ts');
        const { withContext } = await import('../services/context.ts');
        const { reminderText, reviewLists } = await import('../services/review.ts');
        // Simple mode gives no review text (ruling S1: the user settings decide; anything unreadable is strict).
        let strict = true;
        try {
          strict = (await import('../install/strict.ts')).strictMode();
        } catch {
          strict = true;
        }
        const { status, text } = withContext(cwd, 'hook', (ctx) => {
          const due = reviewDue(ctx).items;
          return { status: statusLine(ctx, due.length), text: strict ? reminderText('session', reviewLists(ctx), due) : null };
        });
        // ponytail: in process; move to a detached child if a backup nears the 10 s hook timeout
        const { dailyBackup } = await import('../services/backup.ts');
        const { problems } = await dailyBackup(cwd);
        const { refreshLatest, updateNotice } = await import('../services/update.ts');
        await refreshLatest();
        const update = updateNotice();
        // Final review M1: the failures first, so the 1,500 cut takes the end of the reminder, never a failure.
        const owner = [...problems.map((p) => `EKB backup failed: ${p}`), ...(update === null ? [] : [update]), ...(text === null ? [] : [text])];
        emit([...(status === null ? [] : [status]), ...owner].join('\n'), owner.join('\n'), input.source);
      }
    } catch (e) {
      let msg = e instanceof Error ? e.message : String(e);
      try {
        msg = (await import('../services/validate.ts')).escapeForDisplay(msg);
      } catch {
        msg = msg.replace(/[^\x20-\x7e]/g, '?');
      }
      // Ruling F15: the same error line goes to both fields on every source.
      const line = `EKB unavailable: ${msg.slice(0, 300)}`;
      process.stdout.write(JSON.stringify({ systemMessage: line, hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: line } }) + '\n');
    }
  }
} catch {
  // No readable input: nothing to report.
}
process.exitCode = 0;
