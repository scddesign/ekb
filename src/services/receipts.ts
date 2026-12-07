import { EkbError } from '../repo/errors.ts';
import { roleFor } from '../retrieval/roles.ts';
import { type Ctx, requireProject } from './context.ts';
import { gitOut } from './preconditions.ts';
import { cleanText, scanSecrets } from './validate.ts';

export const RECEIPT_TOOLS = ['ekb_context', 'ekb_search', 'ekb_get', 'ekb_list', 'ekb_preconditions'];
export const RECEIPT_HOURS = 4;

const QUERY_KEYS = ['task', 'query', 'ref', 'id', 'category', 'suite', 'command', 'stage', 'files', 'components', 'categories'];
const RETURNED_MAX = 100;
const TEXT_MAX = 500;
const LIST_MAX = 50;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const parse = (s: string): Obj | null => {
  try {
    const v: unknown = JSON.parse(s);
    return isObj(v) ? v : null;
  } catch {
    return null;
  }
};
const firstText = (blocks: unknown[]): Obj | null => {
  const b = blocks.find((x): x is Obj => isObj(x) && x.type === 'text' && typeof x.text === 'string');
  return b ? parse(b.text as string) : null;
};

/** The tool's result as an object, whichever shape the client sent; null when it is none of them. */
export function responseData(toolResponse: unknown): Obj | null {
  if (isObj(toolResponse) && isObj(toolResponse.structuredContent)) return toolResponse.structuredContent;
  if (Array.isArray(toolResponse)) return firstText(toolResponse);
  if (isObj(toolResponse) && Array.isArray(toolResponse.content)) return firstText(toolResponse.content);
  if (typeof toolResponse === 'string') return parse(toolResponse);
  return isObj(toolResponse) ? toolResponse : null;
}

const cut = (v: unknown): unknown => {
  if (typeof v === 'string') return v.slice(0, TEXT_MAX);
  if (Array.isArray(v)) return v.slice(0, LIST_MAX).map(cut);
  return v;
};

function queryOf(tool: string, input: Obj, data: Obj): Obj {
  const q: Obj = {};
  for (const k of QUERY_KEYS) if (input[k] !== undefined) q[k] = cleanText(input[k]);
  if (tool === 'ekb_preconditions' && typeof data.suite === 'string') q.suite = cleanText(data.suite);
  // Final review I2: scan the whole text, then cut, so a secret across the cut is still found (as gate.ts does).
  const secret = scanSecrets(q);
  return secret === null ? Object.fromEntries(Object.entries(q).map(([k, v]) => [k, cut(v)])) : { redacted: secret };
}

/** REF@revision or the bare ref; global: only when the item says it is global (ruling F14). */
function refOf(item: unknown): string | null {
  if (!isObj(item) || typeof item.ref !== 'string') return null;
  const ref = item.scope === 'global' && !item.ref.startsWith('global:') ? `global:${item.ref}` : item.ref;
  return typeof item.revision === 'number' ? `${ref}@${item.revision}` : ref;
}

const listOf = (data: Obj, key: string): unknown[] => (Array.isArray(data[key]) ? (data[key] as unknown[]) : []);

function returnedOf(data: Obj): string[] {
  const out = new Set<string>();
  for (const item of [...listOf(data, 'mandatory'), ...listOf(data, 'results'), ...listOf(data, 'items'),
    ...listOf(data, 'preconditions'), data]) {
    const r = refOf(item);
    if (r !== null) out.add(r);
  }
  return [...out].slice(0, RETURNED_MAX);
}

/** Only full items say why they are mandatory, so a cut-down item (overflow) is never counted as blocking. */
function blockingOf(data: Obj): string[] {
  const hit = (item: unknown, test: (o: Obj) => boolean): string[] => {
    const ref = isObj(item) && test(item) ? refOf({ ...item, revision: undefined }) : null;
    return ref === null ? [] : [ref];
  };
  return [
    ...listOf(data, 'mandatory').flatMap((i) => hit(i, (o) => Array.isArray(o.why) && o.why.includes('mandatory:blocking_precondition'))),
    ...listOf(data, 'preconditions').flatMap((i) => hit(i, (o) => o.blocking === true)),
  ];
}

const plusHours = (d: Date, h: number): string => new Date(d.getTime() + h * 3_600_000).toISOString();

export type ReceiptInput = { sessionId: string; agentId?: string; agentType?: string; tool: string; toolInput: Obj; toolResponse: unknown };

/** One consultation_events row for a successful EKB read tool call; null when the call is not a receipt. */
export function recordReceipt(ctx: Ctx, r: ReceiptInput, now = new Date()): { id: number } | null {
  if (!RECEIPT_TOOLS.includes(r.tool)) return null;
  const data = responseData(r.toolResponse);
  if (data === null || Object.hasOwn(data, 'error')) return null;
  const { loc, db } = requireProject(ctx);
  const agentType = r.agentType ?? (typeof r.toolInput.agent_type === 'string' ? r.toolInput.agent_type : undefined);
  const role = typeof r.toolInput.role === 'string' ? r.toolInput.role : roleFor(agentType, loc.marker.roles);
  const stage = typeof r.toolInput.stage === 'string' ? r.toolInput.stage : null;
  // ponytail: no pruning; add a retention sweep when consultation_events passes 100,000 rows
  const res = db.prepare(`INSERT INTO consultation_events (at, session_id, agent_id, agent_type, tool, stage, role, query, returned,
      blocking, overflow, git_head, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    now.toISOString(), r.sessionId, r.agentId ?? null, r.agentType ?? null, r.tool, stage, role,
    JSON.stringify(queryOf(r.tool, r.toolInput, data)), JSON.stringify(returnedOf(data)), JSON.stringify(blockingOf(data)),
    data.overflow === true ? 1 : 0, gitOut(loc.root, ['rev-parse', 'HEAD']), plusHours(now, RECEIPT_HOURS));
  return { id: Number(res.lastInsertRowid) };
}

export type ReceiptCheck = {
  ok: boolean; reason: 'ok' | 'none' | 'expired' | 'git head changed';
  receipt: { at: string; tool: string; stage: string | null; returned: string[]; expires_at: string } | null;
};

/** Ruling 17: the newest row of the session for a stage, or for a suite (from ekb_preconditions); good for 4 hours and until HEAD moves. */
export function checkReceipt(ctx: Ctx, q: { sessionId: string; suite?: string; stage?: string }, now = new Date()): ReceiptCheck {
  if ((q.suite === undefined) === (q.stage === undefined)) throw new EkbError('VALIDATION', 'give exactly one of suite and stage');
  const { loc, db } = requireProject(ctx);
  const where = q.stage !== undefined ? 'stage = ?' : "tool = 'ekb_preconditions' AND json_extract(query, '$.suite') = ?";
  const row = db.prepare(`SELECT at, tool, stage, returned, expires_at, git_head FROM consultation_events
      WHERE session_id = ? AND ${where} ORDER BY id DESC LIMIT 1`).get(q.sessionId, (q.stage ?? q.suite)!) as
    { at: string; tool: string; stage: string | null; returned: string; expires_at: string; git_head: string | null } | undefined;
  if (!row) return { ok: false, reason: 'none', receipt: null };
  const receipt = { at: row.at, tool: row.tool, stage: row.stage, returned: JSON.parse(row.returned) as string[], expires_at: row.expires_at };
  if (row.expires_at <= now.toISOString()) return { ok: false, reason: 'expired', receipt };
  if (row.git_head !== gitOut(loc.root, ['rev-parse', 'HEAD'])) return { ok: false, reason: 'git head changed', receipt };
  return { ok: true, reason: 'ok', receipt };
}
