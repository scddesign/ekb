export type Role = 'architect' | 'planner' | 'developer' | 'test_designer' | 'test_executor' | 'security_auditor' | 'code_reviewer'
  | 'orchestrator' | 'documentation';

const weights = (...cats: string[]): Partial<Record<string, number>> => Object.fromEntries(cats.map((c) => [c, 15]));

/** Handoff 12: each listed category weighs 15 for the role; every other category 0. */
export const ROLE_WEIGHTS: Record<Role, Partial<Record<string, number>>> = {
  architect: weights('decision', 'risk', 'standard', 'debt'),
  planner: weights('open_issue', 'risk', 'decision', 'handoff'),
  developer: weights('known_issue', 'lesson', 'standard', 'procedure'),
  test_designer: weights('test_precondition', 'known_issue', 'lesson'),
  test_executor: weights('test_precondition', 'procedure'),
  security_auditor: weights('security_finding', 'risk', 'decision'),
  code_reviewer: weights('standard', 'decision', 'known_issue', 'open_issue'),
  orchestrator: weights('handoff', 'open_issue', 'project_memory'),
  documentation: weights('decision', 'project_memory', 'standard'),
};

export const ROLES = Object.keys(ROLE_WEIGHTS) as Role[];

/** Spec 10.5: the first rows name exact agent types (any case). */
const EXACT: Record<string, Role> = { plan: 'planner', explore: 'developer', 'general-purpose': 'developer', claude: 'developer' };
/** Spec 10.5, the name rows in table order: a case-insensitive substring of the agent type. */
const TABLE: [string, Role][] = [
  ['security', 'security_auditor'], ['audit', 'security_auditor'], ['access-control', 'security_auditor'],
  ['architect', 'architect'], ['test-design', 'test_designer'], ['test-run', 'test_executor'], ['doc', 'documentation'],
  ['review', 'code_reviewer'],
];

/** The role for an agent type: a project override (exact name, any case) wins; the main loop (undefined) is the orchestrator. */
export function roleFor(agentType: string | undefined, overrides?: Record<string, string>): Role {
  if (agentType === undefined) return 'orchestrator';
  const t = agentType.toLowerCase();
  const o = Object.entries(overrides ?? {}).find(([k]) => k.toLowerCase() === t)?.[1];
  if (o && (ROLES as string[]).includes(o)) return o as Role;
  return Object.hasOwn(EXACT, t) ? EXACT[t]! : TABLE.find(([k]) => t.includes(k))?.[1] ?? 'developer';
}
