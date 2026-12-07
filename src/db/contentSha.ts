import { createHash } from 'node:crypto';

export const CONTENT_COLUMNS: readonly string[] = [
  'category', 'ref', 'title', 'summary', 'body', 'severity', 'applies_paths',
  'applies_versions', 'ext', 'evidence', 'tags', 'components', 'superseded_by', 'archived_at',
];

export function contentSha(values: unknown[]): string {
  const normalized = values.map((v) => (v === undefined ? null : v));
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}
