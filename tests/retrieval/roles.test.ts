import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ROLE_WEIGHTS, roleFor } from '../../src/retrieval/roles.ts';

test('roleFor follows the spec 10.5 table', () => {
  const cases: [string | undefined, string][] = [
    [undefined, 'orchestrator'],
    ['Plan', 'planner'],
    ['Explore', 'developer'],
    ['general-purpose', 'developer'],
    ['claude', 'developer'],
    ['security-reviewer', 'security_auditor'],
    ['code-AUDIT', 'security_auditor'],
    ['access-control-checker', 'security_auditor'],
    ['solution-architect', 'architect'],
    ['test-designer', 'test_designer'],
    ['test-runner', 'test_executor'],
    ['docs-writer', 'documentation'],
    ['code-reviewer', 'code_reviewer'],
    ['my-thing', 'developer'],
    // Spec 10.5: Plan, Explore, general-purpose and claude are exact types; only the last two rows match substrings.
    ['claude-security-auditor', 'security_auditor'],
    ['security-planner', 'security_auditor'],
    ['planning-architect', 'architect'],
    ['CLAUDE', 'developer'],
    ['PLAN', 'planner'],
    ['explorer-bot', 'developer'],
    ['planner', 'developer'],
  ];
  for (const [t, role] of cases) assert.equal(roleFor(t), role, String(t));
});

test('a project override wins, matched case-insensitively', () => {
  assert.equal(roleFor('my-thing', { 'My-Thing': 'architect' }), 'architect');
  assert.equal(roleFor('Plan', { plan: 'code_reviewer' }), 'code_reviewer');
  assert.equal(roleFor('other', { plan: 'code_reviewer' }), 'developer');
});

test('ROLE_WEIGHTS gives 15 to the listed categories and nothing else', () => {
  assert.equal(ROLE_WEIGHTS.developer?.known_issue, 15);
  assert.equal(ROLE_WEIGHTS.test_executor?.procedure, 15);
  assert.equal(ROLE_WEIGHTS.orchestrator?.project_memory, 15);
  assert.equal(ROLE_WEIGHTS.developer?.decision, undefined);
  assert.equal(Object.keys(ROLE_WEIGHTS).length, 9);
});
