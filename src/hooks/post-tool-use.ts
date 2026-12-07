// Claude Code PostToolUse hook for the EKB MCP read tools: records one consultation receipt (spec 10.3) in the project the
// tool read. It must never block or slow an agent: every path exits 0, and it is silent unless a receipt could not be written.
import fs from 'node:fs';

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

try {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  const tool = /^mcp__ekb__(ekb_\w+)$/.exec(str(input.tool_name) ?? '')?.[1];
  const toolInput: unknown = input.tool_input;
  const sessionId = str(input.session_id);
  const cwd = typeof toolInput === 'object' && toolInput !== null ? str((toolInput as Record<string, unknown>).cwd) : undefined;
  if (tool !== undefined && sessionId !== undefined && cwd !== undefined) {
    try {
      const { findProject } = await import('../project/discover.ts');
      if (findProject(cwd)) {
        const { withContext } = await import('../services/context.ts');
        const { recordReceipt } = await import('../services/receipts.ts');
        withContext(cwd, 'hook', (ctx) => recordReceipt(ctx, { sessionId, tool, toolInput: toolInput as Record<string, unknown>,
          toolResponse: input.tool_response, agentId: str(input.agent_id), agentType: str(input.agent_type) }));
      }
    } catch (e) {
      let msg = e instanceof Error ? e.message : String(e);
      try {
        msg = (await import('../services/validate.ts')).escapeForDisplay(msg);
      } catch {
        msg = msg.replace(/[^\x20-\x7e]/g, '?');
      }
      const additionalContext = `EKB unavailable: the consultation receipt was not recorded (${msg.slice(0, 300)})`.slice(0, 1500);
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext } }) + '\n');
    }
  }
} catch {
  // No readable input: nothing to report.
}
process.exitCode = 0;
