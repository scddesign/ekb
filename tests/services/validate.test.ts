import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EkbError } from '../../src/repo/errors.ts';
import { CAPS, assertNoSecrets, cleanText, relPathInside, scanSecrets } from '../../src/services/validate.ts';
import { EXT_SCHEMA_NAMES, extSchemaFor } from '../../src/services/extSchemas.ts';

const code = (c: string) => (err: unknown) => err instanceof EkbError && err.code === c;

test('cleanText strips NUL, ESC and DEL but keeps tab and newline', () => {
  assert.deepEqual(cleanText({ a: 'x\u0000y\u001b\u007f\tz\n' }), { a: 'xy\tz\n' });
  assert.deepEqual(cleanText({ 'k\u0000': ['a\u0001', 1, true, null] }), { k: ['a', 1, true, null] });
});

test('scanSecrets finds each pattern', () => {
  const rows: [string, string][] = [
    ['AKIAABCDEFGHIJKLMNOP', 'aws_key'],
    ['-----BEGIN RSA PRIVATE KEY-----', 'private_key'],
    ['password=hunter2', 'password'],
    ['Password: hunter2', 'password'],
    ['Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345', 'bearer'],
    ['postgres://u:pw@host/db', 'credential_url'],
    ['DB_PASSWORD=hunter2', 'password'],
    ['MYSQL_ROOT_PASSWORD: abc', 'password'],
    ['dbPassword=abc', 'password'],
    ['{"DB_PASSWORD": "hunter2"}', 'password'],
  ];
  for (const [input, name] of rows) assert.equal(scanSecrets(input), name, input);
  assert.equal(scanSecrets('use a strong password policy'), null);
  assert.equal(scanSecrets({ a: ['x', { b: 'password=z' }] }), 'password');
  // C1: prefixed keys are caught through the key=value leaf check too.
  assert.equal(scanSecrets({ DB_PASSWORD: 'hunter2' }), 'password');
  assert.equal(scanSecrets({ env: { MYSQL_ROOT_PASSWORD: 'abc' } }), 'password');
  // Prose stays clean after the leading  was dropped.
  for (const prose of ['use a strong password policy', 'passwordless login is enabled', 'rotate the DB password monthly', 'the password field must not be empty'])
    assert.equal(scanSecrets(prose), null, prose);
});

test('assertNoSecrets hint names the pattern, not the value', () => {
  assert.throws(() => assertNoSecrets({ x: 'password=hunter2' }), (e: unknown) =>
    e instanceof EkbError && e.code === 'VALIDATION' && !e.message.includes('hunter2') &&
    e.hint === 'remove the password from the record');
  assertNoSecrets('clean');
});

test('relPathInside normalizes and refuses escapes', () => {
  assert.equal(relPathInside('C:\\p', 'C:\\p\\src\\a.ts'), 'src/a.ts');
  assert.equal(relPathInside('C:\\p', 'src\\b.ts'), 'src/b.ts');
  assert.throws(() => relPathInside('C:\\p', '../x'), code('VALIDATION'));
  assert.throws(() => relPathInside('C:\\p', 'C:\\other\\a.ts'), code('VALIDATION'));
  assert.equal(relPathInside('/p', '/p/src/a.ts'), 'src/a.ts');
  assert.throws(() => relPathInside('/p', '/q/a.ts'), code('VALIDATION'));
});

test('scanSecrets catches quoted keys and object key/value pairs, in linear time', () => {
  assert.equal(scanSecrets('{"password": "x"}'), 'password');
  assert.equal(scanSecrets({ password: 'hunter2' }), 'password');
  assert.equal(scanSecrets({ a: { password: 'hunter2' } }), 'password');
  const t0 = performance.now();
  assert.equal(scanSecrets('a'.repeat(20000)), null);
  assert.ok(performance.now() - t0 < 50);
});

test('CAPS is frozen', () => {
  assert.ok(Object.isFrozen(CAPS));
  assert.equal(CAPS.limitMax, 40);
});

const tcp = (host: string) => ({ blocking: true, check: { type: 'tcp_listening', host, port: 3307 } });
const sha = 'a'.repeat(64);
const script = (path: string, extra: object = { sha256: sha }) => ({ blocking: true, check: { type: 'script', path, ...extra } });

test('ext schemas', () => {
  const rows: [string, unknown, boolean][] = [
    ['risk', { likelihood: 6 }, false],
    ['risk', { likelihood: 3, impact: 2 }, true],
    ['risk', { foo: 1 }, false],
    ['test_precondition', tcp('10.0.0.5'), true],
    ['test_precondition', tcp('8.8.8.8'), false],
    ['test_precondition', tcp('localhost'), true],
    ['test_precondition', tcp('172.32.0.1'), false],
    ['test_precondition', tcp('010.0.0.1'), false],
    ['test_precondition', { check: { type: 'env_equals', var: 'A' } }, false],
    ['test_precondition', { check: { type: 'env_equals', var: 'A', value: 'b' } }, true],
    ['test_precondition', { check: { type: 'env_matches', var: 'A' } }, false],
    ['test_precondition', { check: { type: 'env_matches', var: 'A', regex: '^b$' } }, true],
    ['test_precondition', { check: { type: 'env_absent', var: 'A' } }, true],
    ['test_precondition', { check: { type: 'env_absent', var: 'A', value: 'b' } }, false],
    ['test_precondition', { check: { type: 'env_equals', var: 'A', value: 'b', regex: 'b' } }, false],
    ['test_precondition', script('scripts/tools/c.js'), true],
    ['test_precondition', script('../x.js'), false],
    ['test_precondition', script('scripts/other/c.js'), false],
    ['test_precondition', script('scripts/tools/c.js', {}), false],
    ['test_precondition', { check: { type: 'git_branch_matches', regex: '(' } }, false],
    ['standard', { rule: 'x', examples: ['a'] }, true],
    ['standard', { rule: 5 }, false],
  ];
  for (const [cat, ext, ok] of rows)
    assert.equal(extSchemaFor(cat).safeParse(ext).success, ok, `${cat} ${JSON.stringify(ext)}`);
  assert.equal(EXT_SCHEMA_NAMES.risk, 'RiskExt');
});
