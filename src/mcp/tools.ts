import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { classifyError, RETRYABLE } from '../repo/errors.ts';

export function ok(data: Record<string, unknown>): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
}

const MAX_TEXT = 24_000;

const MAX_PROSE = 8_000;
const cap = (s: string): string => (s.length > MAX_PROSE ? `${s.slice(0, MAX_PROSE)} [truncated]` : s);

/** The spec 8 error shape. M5: the text is capped at 24,000 characters; message and hint at 8,000 each, then details. */
export function fail(e: unknown, opening = false): CallToolResult {
  const err = classifyError(e, opening);
  const hint = err.hint == null ? null : cap(err.hint);
  const base = { code: err.code, message: cap(err.message), hint, retryable: RETRYABLE.has(err.code) };
  let error: Record<string, unknown> = err.details !== undefined ? { ...base, details: err.details } : base;
  let text = JSON.stringify({ error });
  // Re-escaping can grow the cut text, so halve until it fits.
  const json = JSON.stringify(err.details) ?? '';
  for (let n = MAX_TEXT - JSON.stringify({ error: base }).length - 50; text.length > MAX_TEXT && n >= 0; n = n ? Math.floor(n / 2) : -1) {
    error = { ...base, details: `${json.slice(0, n)} [truncated]` };
    text = JSON.stringify({ error });
  }
  return { content: [{ type: 'text', text }], structuredContent: { error }, isError: true };
}
