import type { DatabaseSync } from 'node:sqlite';
import type * as z from 'zod/v4';
import { nowIso } from '../db/time.ts';
import { writeAudit } from '../repo/audit.ts';
import { getEntry, updateEntryIn } from '../repo/entries.ts';
import { withTx } from '../repo/tx.ts';
import type { Channel, Entry } from '../repo/types.ts';
import type { RiskScopeSchema } from './extSchemas.ts';
import { globHits } from './validate.ts';

export type RiskScope = z.output<typeof RiskScopeSchema>;
export type Observation = {
  severity?: string | null; components: string[]; paths: string[]; version?: string | null;
  reach?: { tenant?: string; min_level?: number }; evidenceFingerprints: string[]; exploitation: boolean;
};

const RANK: Record<string, number> = { info: 1, low: 2, medium: 3, high: 4, critical: 5 };
const list = (s: string): string[] => s.split(',').map((x) => x.trim()).filter(Boolean);

/** Plan ruling 5: an exact list item, or an `N.x` item that is a prefix of the version. */
export function versionIn(v: string, versions: string): boolean {
  return list(versions).some((item) => item === v || (item.endsWith('.x') && v.startsWith(item.slice(0, -1))));
}

/** Spec 5.3: the reasons an observation falls outside an accepted risk's scope; [] when it is inside. */
export function scopeViolations(scope: RiskScope, obs: Observation): string[] {
  const out: string[] = [];
  const ceiling = scope.severity_ceiling;
  if (ceiling && obs.severity && (RANK[obs.severity] ?? 0) > RANK[ceiling]!) out.push('severity');
  const comps = scope.components ?? [];
  const globs = scope.paths ?? [];
  // Paths locate the code exactly; component names are free labels, so they decide only when there are no paths to compare.
  const pathsDecide = globs.length > 0 && obs.paths.length > 0;
  if (comps.length && !pathsDecide && obs.components.some((c) => !comps.includes(c))) out.push('component');
  if (globs.length && obs.paths.some((p) => !globs.some((g) => globHits([p], g)))) out.push('path');
  if (scope.versions && obs.version && list(obs.version).some((v) => !versionIn(v, scope.versions!))) out.push('version');
  const r = scope.reach;
  if (r && obs.reach && ((r.tenant !== undefined && r.tenant !== '*' && obs.reach.tenant !== undefined && obs.reach.tenant !== r.tenant)
    || (r.min_level !== undefined && obs.reach.min_level !== undefined && obs.reach.min_level < r.min_level))) out.push('reach');
  const known = scope.evidence_fingerprints ?? [];
  // Ruling T4a: exploitation evidence without a fingerprint counts as unknown.
  if (obs.exploitation && (!obs.evidenceFingerprints.length || obs.evidenceFingerprints.some((f) => !known.includes(f)))) {
    out.push('exploitation');
  }
  return out;
}

/** Ruling 5: an accepted risk's scope is its own ext.scope, read live; any other status has none (ruling T4c). */
export function acceptedScope(db: DatabaseSync, riskId: string): RiskScope | null {
  const risk = getEntry(db, riskId);
  return risk?.status === 'accepted' ? (risk.ext.scope ?? {}) as RiskScope : null;
}

export function observationOf(e: Entry): Observation {
  const reach = e.ext.reach;
  const fps = [e.ext.evidence_fingerprint, ...e.evidence.map((x) => x.fingerprint)].filter((f): f is string => typeof f === 'string');
  return {
    severity: e.severity, components: e.components, paths: e.appliesPaths, version: e.appliesVersions,
    ...(reach && typeof reach === 'object' ? { reach: reach as Observation['reach'] } : {}),
    evidenceFingerprints: fps, exploitation: e.evidence.some((x) => x.kind === 'exploitation'),
  };
}

/** The only system_only writer: moves the risk and writes the reason beside updateEntryIn's update row. */
function move(db: DatabaseSync, risk: Entry, to: string, reasons: string[], actor: string, channel: Channel): void {
  updateEntryIn(db, risk.id, risk.revision, { status: to }, actor, `reassessment: ${reasons.join(', ')}`, channel);
  writeAudit(db, { actor, channel, entryId: risk.id, action: 'reassess',
    detail: { ref: risk.ref, from_status: risk.status, to_status: to, reasons } });
}

/** Spec 5.3: new evidence linked to an accepted (or mitigated) risk reopens it when it falls outside the scope. Caller owns the tx. */
export function reassessOnLinkIn(db: DatabaseSync, riskRow: Entry, other: Entry, actor: string, channel: Channel):
  { reopened: boolean; reasons: string[] } {
  const risk = getEntry(db, riskRow.id)!;
  if (risk.category !== 'risk' || risk.archivedAt || !['accepted', 'mitigated'].includes(risk.status) || (other.category === 'risk' && other.id !== risk.id)) {
    return { reopened: false, reasons: [] };
  }
  const scope = acceptedScope(db, risk.id);
  const reasons = scope ? scopeViolations(scope, observationOf(other)) : ['no_frozen_scope'];
  if (reasons.length) move(db, risk, 'reopened', reasons, actor, channel);
  return { reopened: reasons.length > 0, reasons };
}

/** Moves accepted risks whose acceptance ran out (review_due, ruling 4) to expired; returns their refs. */
export function reassessDue(db: DatabaseSync, actor: string, channel: Channel, now = nowIso()): string[] {
  const run = (): string[] => {
    const rows = db.prepare(`SELECT id FROM entries WHERE category = 'risk' AND status = 'accepted' AND archived_at IS NULL
        AND review_due <= ?`).all(now) as { id: string }[];
    return rows.map(({ id }) => {
      const risk = getEntry(db, id)!;
      move(db, risk, 'expired', ['expires_at'], actor, channel);
      return risk.ref;
    });
  };
  return db.isTransaction ? run() : withTx(db, run);
}
