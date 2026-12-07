// Claude Code SubagentStart hook: gives a starting subagent the EKB briefing (spec 10.2). Always exits 0; silent outside a project.
import fs from 'node:fs';

// Final review M4: at most 1,500 characters, as session-start (the briefing's first line holds the unbounded id).
const emit = (text: string): void => {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: text.slice(0, 1_500) } }) + '\n');
};

try {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  const cwd: unknown = input.cwd;
  const agentType: string | undefined = typeof input.agent_type === 'string' ? input.agent_type : undefined;
  if (typeof cwd === 'string' && cwd !== '') {
    try {
      const { findProject } = await import('../project/discover.ts');
      if (findProject(cwd)) {
        const { subagentBriefing } = await import('../services/briefing.ts');
        const { withContext } = await import('../services/context.ts');
        emit(withContext(cwd, 'hook', (ctx) => subagentBriefing(ctx, agentType)));
      }
    } catch (e) {
      let msg = e instanceof Error ? e.message : String(e);
      try {
        msg = (await import('../services/validate.ts')).escapeForDisplay(msg);
      } catch {
        msg = msg.replace(/[^\x20-\x7e]/g, '?');
      }
      emit(`EKB unavailable: ${msg.slice(0, 300)}`);
    }
  }
} catch {
  // No readable input: nothing to report.
}
process.exitCode = 0;
