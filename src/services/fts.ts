import { cleanText } from './validate.ts';

/** Free text as an FTS5 query: each whitespace token a quoted phrase, joined with OR; null when nothing is searchable. */
export function ftsQuery(text: string): string | null {
  const parts = cleanText(text).split(/\s+/).filter((t) => /[\p{L}\p{N}]/u.test(t)).map((t) => `"${t.replaceAll('"', '""')}"`);
  return parts.length ? parts.join(' OR ') : null;
}
