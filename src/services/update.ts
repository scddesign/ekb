// Update notice (owner 2026-12-07): the newest public release, asked of GitHub at most once a day and cached in the profile.
import fs from 'node:fs';
import path from 'node:path';
import { profileDir } from '../db/paths.ts';
import { VERSION } from '../version.ts';

export const RELEASES = 'https://github.com/scddesign/ekb/releases';
const API = 'https://api.github.com/repos/scddesign/ekb/releases/latest';
const DAY = 24 * 3_600_000;
const SEMVER = /^\d+\.\d+\.\d+$/;
const cacheFile = (): string => path.join(profileDir(), 'update.json');

/** True when version a is newer than b; both are x.y.z. */
export function newer(a: string, b: string): boolean {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! > y[i]!;
  return false;
}

const readCache = (): { checkedAt?: unknown; latest?: unknown } => {
  try {
    return JSON.parse(fs.readFileSync(cacheFile(), 'utf8')) ?? {};
  } catch {
    return {};
  }
};

/** The newest release this computer has heard of, or null. Reads the cache only: no network. */
export function knownLatest(): string | null {
  const { latest } = readCache();
  return typeof latest === 'string' && SEMVER.test(latest) ? latest : null;
}

/** Asks GitHub for the newest release when the cache is a day old or more. Never throws; off with EKB_UPDATE_CHECK=off. */
export async function refreshLatest(now = Date.now(), get: typeof fetch = fetch): Promise<void> {
  if (process.env.EKB_UPDATE_CHECK === 'off') return;
  const c = readCache();
  const age = typeof c.checkedAt === 'number' ? now - c.checkedAt : -1;
  if (age >= 0 && age < DAY) return;
  let latest = knownLatest();
  try {
    const r = await get(API, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'ekb' }, signal: AbortSignal.timeout(3_000) });
    if (r.ok) {
      const tag = String(((await r.json()) as { tag_name?: unknown }).tag_name ?? '').replace(/^v/, '');
      if (SEMVER.test(tag)) latest = tag;
    }
  } catch {
    // Offline or refused: asked again tomorrow.
  }
  try {
    fs.mkdirSync(profileDir(), { recursive: true });
    fs.writeFileSync(cacheFile(), JSON.stringify({ checkedAt: now, latest }));
  } catch {
    // A profile that cannot be written only means asking again next session.
  }
}

/** One line for the owner when a newer release is known, else null. */
export function updateNotice(latest = knownLatest()): string | null {
  if (latest === null || !newer(latest, VERSION)) return null;
  return `EKB ${latest} is available (this is ${VERSION}). Update: npm install -g ${RELEASES}/download/v${latest}/ekb-${latest}.tgz, `
    + 'then ekb setup --apply, then restart Claude Code.';
}
