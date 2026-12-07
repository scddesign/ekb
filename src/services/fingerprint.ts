import { createHash } from 'node:crypto';

/** Spec 7.4: lower-case, strip quoted values, paths, hex, ULIDs and numbers, then the unique word tokens. */
export function tokens(text: string): string[] {
  const t = text.toLowerCase()
    .replace(/"[^"]*"|`[^`]*`|(?<![\p{L}\p{N}])'[^']*'(?![\p{L}\p{N}])/gu, ' ')
    .replace(/\S*[\\/]\S*/g, ' ')
    .replace(/\b[0-9a-f]{8,}\b/g, ' ')
    .replace(/\b[0-9a-hjkmnp-tv-z]{26}\b/g, ' ')
    .replace(/\d+/g, ' ');
  return [...new Set(t.split(/[^\p{L}\p{N}_]+/u).filter(Boolean))];
}

export function fingerprint(category: string, component: string, text: string): string {
  return createHash('sha256').update(`${category}|${component}|${tokens(text).sort().join(' ')}`).digest('hex');
}

export function jaccard(a: string[], b: string[]): number {
  const A = new Set(a);
  const B = new Set(b);
  const union = new Set([...A, ...B]).size;
  return union === 0 ? 0 : [...A].filter((x) => B.has(x)).length / union;
}
