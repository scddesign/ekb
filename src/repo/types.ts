export type Channel = 'mcp' | 'cli' | 'hook' | 'migration';
export type Severity = 'critical' | 'high' | 'medium' | 'low' | 'info';
export type Evidence = { kind: string; [k: string]: unknown };

export type EntryInput = {
  category: string; title: string; summary: string; body?: string;
  severity?: Severity | null;
  epistemic?: 'observation' | 'inference' | 'recommendation';
  appliesPaths?: string[]; appliesVersions?: string | null;
  ext?: Record<string, unknown>; evidence?: Evidence[];
  tags?: string[]; components?: string[];
  source?: string | null; sourceKey?: string | null; legacyRef?: string | null;
  fingerprint?: string | null;
  actor: string;
};

export type Entry = {
  rid: number; id: string; ref: string; category: string; title: string; summary: string; body: string;
  status: string; severity: Severity | null; epistemic: string;
  appliesPaths: string[]; appliesVersions: string | null; fingerprint: string | null;
  source: string | null; sourceKey: string | null; evidence: Evidence[];
  ext: Record<string, unknown>; tags: string[]; components: string[]; extText: string;
  contentSha: string; legacyRef: string | null; revision: number; lastReason: string | null;
  createdAt: string; createdBy: string; updatedAt: string; updatedBy: string;
  verifiedAt: string | null; reviewDue: string | null; supersededBy: string | null; archivedAt: string | null;
  reviewRequired: number; reviewedRevision: number | null; reviewedBy: 'agent' | 'owner' | null;
  reviewedAt: string | null; reviewNote: string | null;
};

export type EntryPatch = Partial<Pick<EntryInput,
  'title' | 'summary' | 'body' | 'severity' | 'appliesPaths' | 'appliesVersions' | 'ext' | 'evidence' | 'tags' | 'components'>>
  & { status?: string; epistemic?: string; archivedAt?: string; supersededBy?: string; verifiedAt?: string; reviewDue?: string | null };
