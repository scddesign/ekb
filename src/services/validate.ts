import path from 'node:path';
import { EkbError } from '../repo/errors.ts';

/** Size caps shared by every service. */
export const CAPS = Object.freeze({
  titleMin: 3, titleMax: 200,
  summary: 600,
  body: 20_000,
  ext: 20_000,
  str: 4_000,
  tagItems: 20, tagLen: 64,
  pathItems: 50, pathLen: 260,
  evidenceItems: 50,
  reason: 500,
  task: 2_000,
  query: 500,
  files: 200,
  limitDefault: 12, limitMax: 40,
  maxCharsDefault: 6_000, maxCharsMax: 24_000,
});

const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/** Deep copy with control characters stripped from every string and key. */
export function cleanText<T>(v: T): T {
  if (typeof v === 'string') return v.replace(CONTROL, '') as T;
  if (Array.isArray(v)) return v.map(cleanText) as T;
  if (v !== null && typeof v === 'object')
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k.replace(CONTROL, ''), cleanText(x)])) as T;
  return v;
}

const SECRET_PATTERNS: [string, RegExp][] = [
  ['aws_key', /AKIA[0-9A-Z]{16}/],
  ['private_key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  // No leading \b: '_' is a word character, so DB_PASSWORD= must still match (C1).
  ['password', /password["']?\s*[=:]\s*\S+/i],
  ['bearer', /\bbearer\s+[A-Za-z0-9._~+/-]{20,}/i],
  ['credential_url', /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]+@/i],
];

function* strings(v: unknown): Generator<string> {
  if (typeof v === 'string') yield v;
  else if (Array.isArray(v)) for (const x of v) yield* strings(x);
  else if (v !== null && typeof v === 'object')
    for (const [k, x] of Object.entries(v)) { yield k; if (typeof x === 'string') yield `${k}=${x}`; yield* strings(x); }
}

/** Name of the first secret pattern matching any string (or key) in v, else null. */
export function scanSecrets(v: unknown): string | null {
  for (const s of strings(v)) for (const [name, re] of SECRET_PATTERNS) if (re.test(s)) return name;
  return null;
}

export function assertNoSecrets(v: unknown): void {
  const name = scanSecrets(v);
  if (name) throw new EkbError('VALIDATION', `the record looks like it contains a secret (${name})`, `remove the ${name} from the record`);
}

/** Ruling T6d: path globs match case-insensitively on every platform; every matcher uses this. */
export const globHits = (files: string[], g: string): boolean =>
  files.some((f) => path.posix.matchesGlob(f.replaceAll('\\', '/').toLowerCase(), g.replaceAll('\\', '/').toLowerCase()));

/** Root-relative POSIX path; throws VALIDATION if p lies outside root. */
export function relPathInside(root: string, p: string): string {
  const win = /^[A-Za-z]:[\\/]|^\\\\/.test(root);
  const m = win ? path.win32 : path.posix;
  const r = m.resolve(root);
  const rel = m.relative(r, m.resolve(r, win ? p : p.replaceAll('\\', '/')));
  if (rel === '' || rel.startsWith('..') || m.isAbsolute(rel))
    throw new EkbError('VALIDATION', `path is outside the project root: ${p}`, 'use a path inside the project');
  return rel.split(m.sep).join('/');
}

// Rulings T7a, T7b: controls, format characters (bidi, zero-width, tags) and line separators in agent-written text
// cannot redraw or reorder what the owner reads; each is shown as its escape.
const DISPLAY_CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
export const escapeForDisplay = (s: string): string => s.replace(DISPLAY_CONTROL, (c) => {
  const n = c.codePointAt(0)!.toString(16);
  return n.length > 4 ? `\\u{${n}}` : `\\u${n.padStart(4, '0')}`;
});
