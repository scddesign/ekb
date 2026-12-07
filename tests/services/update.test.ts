import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { health } from '../../src/services/health.ts';
import { knownLatest, newer, refreshLatest, updateNotice } from '../../src/services/update.ts';
import { VERSION } from '../../src/version.ts';
import { sandbox } from '../helpers.ts';

const DAY = 24 * 3_600_000;
const release = (tag: string, calls: string[] = []): typeof fetch => (async (url: string | URL | Request) => {
  calls.push(String(url));
  return new Response(JSON.stringify({ tag_name: tag }), { status: 200 });
}) as typeof fetch;
const next = VERSION.split('.').map((n, i) => (i === 2 ? Number(n) + 1 : n)).join('.');

test('newer compares x.y.z numerically', () => {
  assert.equal(newer('0.10.0', '0.9.9'), true);
  assert.equal(newer('1.0.0', '1.0.0'), false);
  assert.equal(newer('0.1.0', '0.2.0'), false);
});

test('a newer release is cached once a day and named at session start and in health', async () => {
  const sb = sandbox();
  process.env.EKB_UPDATE_CHECK = 'on';
  try {
    const calls: string[] = [];
    const t0 = Date.UTC(2026, 11, 7);
    await refreshLatest(t0, release(`v${next}`, calls));
    assert.equal(knownLatest(), next);
    assert.match(updateNotice()!, new RegExp(`^EKB ${next.replaceAll('.', '\\.')} is available \\(this is ${VERSION.replaceAll('.', '\\.')}\\)`));
    assert.match(updateNotice()!, new RegExp(`npm install -g https://github\\.com/scddesign/ekb/releases/download/v${next}/ekb-${next}\\.tgz`));
    // Within a day nothing is asked; after a day it asks again.
    await refreshLatest(t0 + DAY - 1, release('v99.0.0', calls));
    await refreshLatest(t0 + DAY, release(`v${VERSION}`, calls));
    assert.equal(calls.length, 2);
    assert.equal(knownLatest(), VERSION);
    assert.equal(updateNotice(), null);
    // health reads the cache only.
    fs.writeFileSync(path.join(sb.home, 'update.json'), JSON.stringify({ checkedAt: t0, latest: next }));
    assert.ok(health(sb.mkdir('h')).warnings.some((w) => w.startsWith(`EKB ${next} is available`)));
  } finally {
    process.env.EKB_UPDATE_CHECK = 'off';
    sb.cleanup();
  }
});

test('offline, a bad answer or a bad cache never throws and keeps what was known', async () => {
  const sb = sandbox();
  process.env.EKB_UPDATE_CHECK = 'on';
  try {
    fs.mkdirSync(sb.home, { recursive: true });
    fs.writeFileSync(path.join(sb.home, 'update.json'), '{ not json');
    assert.equal(knownLatest(), null);
    await refreshLatest(1, release(`v${next}`));
    assert.equal(knownLatest(), next);
    await refreshLatest(1 + DAY, (async () => { throw new Error('offline'); }) as typeof fetch);
    assert.equal(knownLatest(), next);
    await refreshLatest(1 + 2 * DAY, release('latest-nightly'));
    assert.equal(knownLatest(), next);
  } finally {
    process.env.EKB_UPDATE_CHECK = 'off';
    sb.cleanup();
  }
});

test('EKB_UPDATE_CHECK=off asks nothing and writes nothing', async () => {
  const sb = sandbox();
  try {
    const calls: string[] = [];
    await refreshLatest(Date.now(), release(`v${next}`, calls));
    assert.deepEqual(calls, []);
    assert.equal(fs.existsSync(path.join(sb.home, 'update.json')), false);
  } finally {
    sb.cleanup();
  }
});
