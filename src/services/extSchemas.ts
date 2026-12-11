import * as z from 'zod/v4';
import { CAPS } from './validate.ts';

const str = z.string().max(CAPS.str);
const strs = z.array(str);
const score = z.number().int().min(1).max(5);
const regex = str.refine((s) => { try { new RegExp(s); return true; } catch { return false; } }, 'invalid regular expression');
const repoPath = str.refine((s) => !/^([A-Za-z]:|[\\/])/.test(s) && !s.split(/[\\/]/).includes('..'), 'must be repo-relative, without ..');

export function privateOrLoopback(h: string): boolean {
  if (h === 'localhost' || h === '::1') return true;
  const m = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/.exec(h);
  if (!m) return false;
  const o = m.slice(1).map(Number);
  if (o.some((n) => n > 255)) return false;
  const [a, b] = o as [number, number];
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}
const host = str.refine(privateOrLoopback, 'host must be loopback or private');
const port = z.number().int().min(1).max(65535);

export const CheckSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('env_equals'), var: str, value: str, envFile: repoPath.optional() }),
  z.strictObject({ type: z.literal('env_matches'), var: str, regex, envFile: repoPath.optional() }),
  z.strictObject({ type: z.literal('env_absent'), var: str, envFile: repoPath.optional() }),
  ...(['tcp_listening', 'tcp_closed'] as const).map((type) =>
    z.strictObject({ type: z.literal(type), host, port })),
  z.strictObject({ type: z.literal('file_exists'), path: repoPath }),
  z.strictObject({ type: z.literal('git_branch_matches'), regex }),
  z.strictObject({ type: z.literal('process_absent'), image: str }),
  z.strictObject({
    type: z.literal('script'),
    path: repoPath.refine((s) => /^scripts\/tools\/[^/\\]+\.(js|mjs|cjs|ts)$/.test(s.replaceAll('\\', '/')), 'must be a script directly under scripts/tools/'),
    args: strs.default([]),
    sha256: z.string().regex(/^[0-9a-fA-F]{64}$/),
  }),
] as unknown as [z.ZodObject, ...z.ZodObject[]]);

export const RiskScopeSchema = z.strictObject({
  components: strs.optional(),
  paths: strs.optional(),
  versions: str.optional(),
  reach: z.strictObject({ tenant: str.optional(), min_level: z.number().int().optional() }).optional(),
  severity_ceiling: z.enum(['critical', 'high', 'medium', 'low', 'info']).optional(),
  evidence_fingerprints: strs.optional(),
});

const obj = (shape: z.ZodRawShape) => z.strictObject(shape);
const o = <T extends z.ZodType>(t: T) => t.optional();

const SCHEMAS: Record<string, [string, z.ZodType]> = {
  known_issue: ['KnownIssueExt', obj({
    symptom: o(str), command: o(str), root_cause: o(str), wrong_way: o(str), right_way: o(str), verify: o(str),
    source_runbook: o(str), source_hash: o(str), workaround: o(str), regression_tests: o(strs) })],
  open_issue: ['OpenIssueExt', obj({
    repro_steps: o(str), expected: o(str), actual: o(str), root_cause: o(str), resolution: o(str),
    decided_by: o(str), regression_tests: o(strs) })],
  risk: ['RiskExt', obj({
    likelihood: o(score), impact: o(score), inherent: o(str), residual: o(str), mitigation: o(str),
    acceptance_rationale: o(str), owner: o(str), approver: o(str), approval_date: o(str), revisit_when: o(str),
    scope: o(RiskScopeSchema) })],
  test_precondition: ['TestPreconditionExt', obj({
    test_suite: o(str), environment: o(str), config: o(str), fixtures: o(str), services: o(strs),
    invalid_conditions: o(strs), blocking: o(z.boolean()), check: o(CheckSchema) })],
  security_finding: ['SecurityFindingExt', obj({
    classification: o(str), cwe: o(strs), attack_surface: o(str), evidence_fingerprint: o(str),
    remediation: o(str), verification: o(str), related_risk_ref: o(str),
    reach: o(obj({ tenant: o(str), min_level: o(z.number().int()) })) })],
  decision: ['DecisionExt', obj({
    kind: o(z.enum(['arch', 'sec'])), context: o(str), decision: o(str), alternatives: o(strs), rationale: o(str),
    tradeoffs: o(str), consequences: o(str), scope: o(str),
    audit_hints: o(obj({ phrasings: o(strs), cwe: o(strs), rules: o(strs), paths: o(strs) })),
    revisit_trigger: o(str) })],
  lesson: ['LessonExt', obj({ what_happened: o(str), correct_practice: o(str), applies_when: o(str), source: o(str) })],
  handoff: ['HandoffExt', obj({
    objective: o(str), done: o(strs), outstanding: o(strs), blockers: o(strs), files: o(strs),
    pending_validation: o(strs), branch: o(str), commit: o(str), next_action: o(str), doc_path: o(str) })],
};

const OPEN: z.ZodType = z.record(z.string(), z.union([str, strs, z.boolean()]));
const OPEN_CATEGORIES = ['standard', 'procedure', 'debt', 'project_memory'];

/** Category to schema name, for health reporting. */
export const EXT_SCHEMA_NAMES: Record<string, string> = {
  ...Object.fromEntries(Object.entries(SCHEMAS).map(([c, [n]]) => [c, n])),
  ...Object.fromEntries(OPEN_CATEGORIES.map((c) => [c, 'OpenExt'])),
};

/** The ext fields a category takes, for an error hint; undefined for the open categories. */
export function extKeysFor(category: string): string[] | undefined {
  const s = SCHEMAS[category]?.[1];
  return s instanceof z.ZodObject ? Object.keys(s.shape) : undefined;
}

/** The ext fields of every category, for the MCP input schema: agents cannot see the zod schemas. */
export const EXT_FIELDS_TEXT = `Category-specific fields; for these categories any other key fails: ${
  Object.keys(SCHEMAS).map((c) => `${c}: ${extKeysFor(c)!.join(', ')}`).join('; ')
}. ${OPEN_CATEGORIES.join(', ')}: any keys with string, string-array or boolean values.`;

export function extSchemaFor(category: string): z.ZodType {
  return SCHEMAS[category]?.[1] ?? OPEN;
}
