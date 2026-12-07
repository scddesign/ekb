import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { sandbox } from '../helpers.ts';
import { openDb } from '../../src/db/open.ts';
import { migrate } from '../../src/db/migrate.ts';
import { EkbError } from '../../src/repo/errors.ts';

function setup() {
  const sb = sandbox();
  const dir = sb.mkdir('migs');
  const db = openDb(path.join(sb.mkdir('db'), 'ekb.db'));
  return { sb, dir, db, done() { db.close(); sb.cleanup(); } };
}
const w = (dir: string, name: string, sql: string) => fs.writeFileSync(path.join(dir, name), sql);

test('applies pending migrations in order and records checksums', () => {
  const t = setup();
  try {
    w(t.dir, '002_b.sql', 'CREATE TABLE b(a);');
    w(t.dir, '001_a.sql', 'CREATE TABLE a(a);');
    assert.deepEqual(migrate(t.db, t.dir), { applied: [1, 2] });
    const rows = t.db.prepare('SELECT version, checksum FROM schema_migrations ORDER BY version').all();
    assert.equal(rows.length, 2);
    for (const r of rows) assert.match(String(r.checksum), /^[0-9a-f]{64}$/);
  } finally { t.done(); }
});

test('second run applies nothing', () => {
  const t = setup();
  try {
    w(t.dir, '001_a.sql', 'CREATE TABLE a(a);');
    migrate(t.db, t.dir);
    assert.deepEqual(migrate(t.db, t.dir), { applied: [] });
  } finally { t.done(); }
});

test('refuses a changed migration', () => {
  const t = setup();
  try {
    w(t.dir, '001_a.sql', 'CREATE TABLE a(a);');
    migrate(t.db, t.dir);
    w(t.dir, '001_a.sql', 'CREATE TABLE a(a, b);');
    assert.throws(() => migrate(t.db, t.dir), (e: unknown) =>
      e instanceof EkbError && e.code === 'MIGRATION_CHECKSUM' && e.message.includes('001_a.sql'));
  } finally { t.done(); }
});

test('refuses an applied migration whose file is gone', () => {
  const t = setup();
  try {
    w(t.dir, '001_a.sql', 'CREATE TABLE a(a);');
    migrate(t.db, t.dir);
    fs.rmSync(path.join(t.dir, '001_a.sql'));
    assert.throws(() => migrate(t.db, t.dir), (e: unknown) =>
      e instanceof EkbError && e.code === 'MIGRATION_CHECKSUM' && e.message.includes('1'));
  } finally { t.done(); }
});

test('checksum verification precedes applying pending files', () => {
  const t = setup();
  try {
    w(t.dir, '001_a.sql', 'CREATE TABLE a(a);');
    migrate(t.db, t.dir);
    w(t.dir, '001_a.sql', 'CREATE TABLE a(z);');
    w(t.dir, '002_b.sql', 'CREATE TABLE b(a);');
    assert.throws(() => migrate(t.db, t.dir), { code: 'MIGRATION_CHECKSUM' });
    assert.equal(t.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='b'").get()?.n, 0);
  } finally { t.done(); }
});

test('CRLF checkout of an applied file keeps the same checksum', () => {
  const t = setup();
  try {
    w(t.dir, '001_a.sql', 'CREATE TABLE a(a);\nCREATE TABLE c(a);\n');
    migrate(t.db, t.dir);
    w(t.dir, '001_a.sql', 'CREATE TABLE a(a);\r\nCREATE TABLE c(a);\r\n');
    assert.deepEqual(migrate(t.db, t.dir), { applied: [] });
  } finally { t.done(); }
});

test('failed migration rolls back', () => {
  const t = setup();
  try {
    w(t.dir, '001_a.sql', 'CREATE TABLE a(a);');
    w(t.dir, '002_bad.sql', 'CREATE TABLE x(a); SELECT nope();');
    assert.throws(() => migrate(t.db, t.dir));
    assert.equal(t.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='x'").get()?.n, 0);
    assert.equal(t.db.prepare('SELECT count(*) AS n FROM schema_migrations WHERE version=2').get()?.n, 0);
    assert.equal(t.db.prepare('SELECT count(*) AS n FROM schema_migrations WHERE version=1').get()?.n, 1);
  } finally { t.done(); }
});

test('default dir applies the shipped migrations', () => {
  const t = setup();
  try {
    assert.deepEqual(migrate(t.db), { applied: [1, 2, 3] });
  } finally { t.done(); }
});

test('two files with the same version are refused', () => {
  const t = setup();
  try {
    w(t.dir, '001_a.sql', 'CREATE TABLE a(a);');
    w(t.dir, '001_b.sql', 'CREATE TABLE b(a);');
    assert.throws(() => migrate(t.db, t.dir), (e: unknown) =>
      e instanceof EkbError && e.code === 'MIGRATION_DUPLICATE' && e.message.includes('001_a.sql') && e.message.includes('001_b.sql'));
    assert.equal(t.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name IN ('a','b')").get()?.n, 0);
  } finally { t.done(); }
});

test('a missing migrations directory throws an EkbError', () => {
  const t = setup();
  try {
    assert.throws(() => migrate(t.db, path.join(t.dir, 'nope')), (e: unknown) =>
      e instanceof EkbError && e.code === 'MIGRATION_MISSING');
  } finally { t.done(); }
});
