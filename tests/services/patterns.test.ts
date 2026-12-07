import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ProjectMarker } from '../../src/project/discover.ts';
import { regexTest, suiteForCommand } from '../../src/services/patterns.ts';

const marker = (gate: unknown): ProjectMarker => ({ id: 'x-aaaaaa', name: 'x', db: 'profile', gate } as ProjectMarker);
const CATASTROPHIC = 'a'.repeat(40) + '!';

test('regexTest answers like RegExp.test', () => {
  assert.equal(regexTest('^npm test', 'npm test -- x'), true);
  assert.equal(regexTest('^npm test', 'ls'), false);
});

test('a catastrophic pattern stops at the limit (hard timeout)', { timeout: 5000 }, () => {
  const t = Date.now();
  assert.throws(() => regexTest('^(a+)+b', CATASTROPHIC, 100), (e: unknown) => (e as { code?: string }).code === 'REGEX_TIMEOUT');
  assert.ok(Date.now() - t < 2000);
});

test('an invalid pattern is REGEX_INVALID', () => {
  assert.throws(() => regexTest('(', 'x'), (e: unknown) => (e as { code?: string }).code === 'REGEX_INVALID');
});

test('a gate of the wrong shape is skipped, never thrown (Review Focus 3)', () => {
  for (const gate of ['npm test', ['npm test'], { unit: 5 }]) assert.equal(suiteForCommand(marker(gate), 'npm test'), null);
  assert.equal(suiteForCommand(marker({ bad: '(', n: 5, unit: 'test:unit' }), 'npm run test:unit'), 'unit');
  assert.equal(suiteForCommand(marker(undefined), 'npm test'), null);
});

test('a gate pattern that runs out of time is refused, not skipped (ruling 11)', { timeout: 5000 }, () => {
  assert.throws(() => suiteForCommand(marker({ slow: '^(a+)+b', unit: 'a' }), CATASTROPHIC),
    (e: unknown) => (e as { code?: string }).code === 'VALIDATION' && /slow/.test((e as Error).message));
});
