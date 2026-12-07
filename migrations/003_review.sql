-- Migration 003: review flags replace the approval gate (review-model design).
-- Approvals stay as history; no trigger reads or writes them any more.

-- 1. Drop the gate, and the three triggers recreated below with UPDATE OF lists (ruling 6).
DROP TRIGGER trg_entries_bu_approval;
DROP TRIGGER trg_entries_au_approval;
DROP TRIGGER trg_entries_bu;
DROP TRIGGER trg_entries_au;
DROP TRIGGER trg_entries_fts_au;

-- Approvals are history (T2a): no trigger consumes them any more, so no update is allowed, used_at included.
DROP TRIGGER trg_approvals_bu;
CREATE TRIGGER trg_approvals_bu BEFORE UPDATE ON approvals
BEGIN SELECT RAISE(ABORT, 'EKB:IMMUTABLE:approvals rows cannot be updated'); END;

-- 2. Review columns. reviewed_at is a timestamp like every other time column (ts_ok).
ALTER TABLE entries ADD COLUMN review_required INTEGER NOT NULL DEFAULT 0;
ALTER TABLE entries ADD COLUMN reviewed_revision INTEGER;
ALTER TABLE entries ADD COLUMN reviewed_by TEXT CHECK (reviewed_by IN ('agent','owner'));
ALTER TABLE entries ADD COLUMN reviewed_at TEXT
  CHECK (reviewed_at IS NULL OR reviewed_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z');
ALTER TABLE entries ADD COLUMN review_note TEXT;

-- 3. Backfill while no UPDATE trigger exists on entries, so it writes no revisions (rulings 4 and 7).
-- Ruling 4: an accepted risk's expiry is its review_due. The value is the authorized_until of its latest
-- used acceptance approval (the subquery reassessDue in src/services/reassess.ts read at version 2).
INSERT INTO audit_events (at, actor, channel, entry_id, action, detail)
SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now'), 'migration-003', 'migration', id, 'migrate',
       json_object('ref', ref, 'review_due_from', review_due, 'review_due_to',
       (SELECT a.authorized_until FROM approvals a WHERE a.entry_id = entries.id AND a.kind = 'transition'
          AND a.to_status = 'accepted' AND a.decision = 'approve' AND a.used_at IS NOT NULL
        ORDER BY a.used_at DESC, a.id DESC LIMIT 1))
  FROM entries
 WHERE category = 'risk' AND status = 'accepted'
   AND (SELECT a.authorized_until FROM approvals a WHERE a.entry_id = entries.id AND a.kind = 'transition'
          AND a.to_status = 'accepted' AND a.decision = 'approve' AND a.used_at IS NOT NULL
        ORDER BY a.used_at DESC, a.id DESC LIMIT 1) IS NOT NULL
   AND review_due IS NOT (SELECT a.authorized_until FROM approvals a WHERE a.entry_id = entries.id AND a.kind = 'transition'
          AND a.to_status = 'accepted' AND a.decision = 'approve' AND a.used_at IS NOT NULL
        ORDER BY a.used_at DESC, a.id DESC LIMIT 1);
UPDATE entries SET review_due =
       (SELECT a.authorized_until FROM approvals a WHERE a.entry_id = entries.id AND a.kind = 'transition'
          AND a.to_status = 'accepted' AND a.decision = 'approve' AND a.used_at IS NOT NULL
        ORDER BY a.used_at DESC, a.id DESC LIMIT 1)
 WHERE category = 'risk' AND status = 'accepted'
   AND (SELECT a.authorized_until FROM approvals a WHERE a.entry_id = entries.id AND a.kind = 'transition'
          AND a.to_status = 'accepted' AND a.decision = 'approve' AND a.used_at IS NOT NULL
        ORDER BY a.used_at DESC, a.id DESC LIMIT 1) IS NOT NULL
   AND review_due IS NOT (SELECT a.authorized_until FROM approvals a WHERE a.entry_id = entries.id AND a.kind = 'transition'
          AND a.to_status = 'accepted' AND a.decision = 'approve' AND a.used_at IS NOT NULL
        ORDER BY a.used_at DESC, a.id DESC LIMIT 1);

-- Ruling 7: what was governed, or carries an approvals row, is flagged.
UPDATE entries SET review_required = 1
 WHERE category IN ('risk','security_finding') OR epistemic = 'approved'
    OR id IN (SELECT entry_id FROM approvals);

-- Ruling 7: an entry whose current revision the owner approved is owner-reviewed. An approve row counts when it
-- was used for the change that made the current revision, or is bound to the current revision and content.
UPDATE entries SET reviewed_revision = revision, reviewed_by = 'owner',
       reviewed_at = (SELECT max(a.approved_at) FROM approvals a
       WHERE a.entry_id = entries.id AND a.decision = 'approve'
         AND ((a.used_at IS NOT NULL AND a.revision + 1 = entries.revision)
           OR (a.revision = entries.revision AND a.base_sha = entries.content_sha))),
       review_note = 'migrated from approval ' || (SELECT max(a.id) FROM approvals a
       WHERE a.entry_id = entries.id AND a.decision = 'approve'
         AND ((a.used_at IS NOT NULL AND a.revision + 1 = entries.revision)
           OR (a.revision = entries.revision AND a.base_sha = entries.content_sha)))
 WHERE EXISTS (SELECT 1 FROM approvals a
       WHERE a.entry_id = entries.id AND a.decision = 'approve'
         AND ((a.used_at IS NOT NULL AND a.revision + 1 = entries.revision)
           OR (a.revision = entries.revision AND a.base_sha = entries.content_sha)));

-- 4. The integrity triggers, bodies verbatim, now UPDATE OF every stored column except the review columns, so a
-- review stamp makes no revision and needs no revision bump (ruling 6).
-- trg_entries_bu: body of 002_governance.sql lines 180-210 (179 and 211 are its BEGIN and END).
CREATE TRIGGER trg_entries_bu BEFORE UPDATE OF rid, id, ref, category, title, summary, body, status, severity, epistemic, applies_paths, applies_versions, fingerprint, source, source_key, evidence, ext, tags, components, ext_text, content_sha, legacy_ref, revision, last_reason, created_at, created_by, updated_at, updated_by, verified_at, review_due, superseded_by, archived_at ON entries
BEGIN
  SELECT RAISE(ABORT, 'EKB:REVISION:revision must be ' || (OLD.revision + 1)) WHERE NEW.revision IS NOT OLD.revision + 1;
  SELECT RAISE(ABORT, 'EKB:INVALID_JSON:duplicate key in ext')
   WHERE EXISTS (SELECT 1 FROM json_tree(NEW.ext) GROUP BY parent, key HAVING count(*) > 1);
  SELECT RAISE(ABORT, 'EKB:CONTENT_SHA:content_sha does not match the content')
   WHERE NEW.content_sha IS NOT ekb_content_sha(NEW.category, NEW.ref, NEW.title, NEW.summary, NEW.body, NEW.severity, NEW.applies_paths, NEW.applies_versions, NEW.ext, NEW.evidence, NEW.tags, NEW.components, NEW.superseded_by, NEW.archived_at);
  SELECT RAISE(ABORT, 'EKB:INVALID_TRANSITION:' || NEW.category || ' ' || OLD.status || ' -> ' || NEW.status)
   WHERE NEW.status IS NOT OLD.status AND NOT EXISTS (
     SELECT 1 FROM lifecycle_transitions
      WHERE category = NEW.category AND from_status = OLD.status AND to_status = NEW.status);
  SELECT RAISE(ABORT, 'EKB:IMMUTABLE:' || c || ' cannot change') FROM (
    SELECT CASE WHEN NEW.rid IS NOT OLD.rid THEN 'rid' WHEN NEW.id IS NOT OLD.id THEN 'id'
                WHEN NEW.ref IS NOT OLD.ref THEN 'ref' WHEN NEW.category IS NOT OLD.category THEN 'category'
                WHEN NEW.created_at IS NOT OLD.created_at THEN 'created_at'
                WHEN NEW.created_by IS NOT OLD.created_by THEN 'created_by' END AS c) WHERE c IS NOT NULL;
  SELECT RAISE(ABORT, 'EKB:RISK_APPROVAL_FIELDS:a risk cannot carry approver or approval_date')
   WHERE NEW.category = 'risk'
     AND (json_type(NEW.ext,'$.approver') IS NOT NULL OR json_type(NEW.ext,'$.approval_date') IS NOT NULL);
  SELECT RAISE(ABORT, 'EKB:EVIDENCE_REQUIRED:verified needs verification evidence')
   WHERE ((NEW.status = 'verified' AND NEW.status IS NOT OLD.status
           AND NEW.category IN ('known_issue','open_issue','security_finding'))
          OR (NEW.epistemic = 'verified' AND OLD.epistemic IS NOT 'verified'))
     AND NOT (json_type(NEW.evidence) = 'array'
              AND (SELECT json_extract(value,'$.result') FROM json_each(NEW.evidence)
                    WHERE json_extract(value,'$.kind') = 'verification' ORDER BY key DESC LIMIT 1) IS 'pass');
  SELECT RAISE(ABORT, 'EKB:IMMUTABLE:recorded verification evidence cannot be changed or removed')
   WHERE EXISTS (
     SELECT 1 FROM (SELECT json(value) AS v, row_number() OVER (ORDER BY key) AS n FROM json_each(OLD.evidence)
                     WHERE json_extract(value,'$.kind') = 'verification') o
     LEFT JOIN (SELECT json(value) AS v, row_number() OVER (ORDER BY key) AS n FROM json_each(NEW.evidence)
                 WHERE json_extract(value,'$.kind') = 'verification') w ON w.n = o.n
     WHERE w.v IS NOT o.v);
END;

-- trg_entries_au: body of 001_init.sql lines 261-262.
CREATE TRIGGER trg_entries_au AFTER UPDATE OF rid, id, ref, category, title, summary, body, status, severity, epistemic, applies_paths, applies_versions, fingerprint, source, source_key, evidence, ext, tags, components, ext_text, content_sha, legacy_ref, revision, last_reason, created_at, created_by, updated_at, updated_by, verified_at, review_due, superseded_by, archived_at ON entries
BEGIN
  INSERT INTO revisions (entry_id, revision, snapshot, changed_at, changed_by, reason)
  VALUES (NEW.id, NEW.revision, json_object('rid', NEW.rid, 'id', NEW.id, 'ref', NEW.ref, 'category', NEW.category, 'title', NEW.title, 'summary', NEW.summary, 'body', NEW.body, 'status', NEW.status, 'severity', NEW.severity, 'epistemic', NEW.epistemic, 'applies_paths', NEW.applies_paths, 'applies_versions', NEW.applies_versions, 'fingerprint', NEW.fingerprint, 'source', NEW.source, 'source_key', NEW.source_key, 'evidence', NEW.evidence, 'ext', NEW.ext, 'tags', NEW.tags, 'components', NEW.components, 'ext_text', NEW.ext_text, 'content_sha', NEW.content_sha, 'legacy_ref', NEW.legacy_ref, 'revision', NEW.revision, 'last_reason', NEW.last_reason, 'created_at', NEW.created_at, 'created_by', NEW.created_by, 'updated_at', NEW.updated_at, 'updated_by', NEW.updated_by, 'verified_at', NEW.verified_at, 'review_due', NEW.review_due, 'superseded_by', NEW.superseded_by, 'archived_at', NEW.archived_at), NEW.updated_at, NEW.updated_by, NEW.last_reason);
END;

-- trg_entries_fts_au: body of 001_init.sql lines 469-472.
CREATE TRIGGER trg_entries_fts_au AFTER UPDATE OF ref, legacy_ref, title, summary, body, tags, ext_text ON entries
BEGIN
  INSERT INTO entries_fts(entries_fts, rowid, ref, legacy_ref, title, summary, body, tags, ext_text)
  VALUES ('delete', OLD.rid, OLD.ref, OLD.legacy_ref, OLD.title, OLD.summary, OLD.body, OLD.tags, OLD.ext_text);
  INSERT INTO entries_fts(rowid, ref, legacy_ref, title, summary, body, tags, ext_text)
  VALUES (NEW.rid, NEW.ref, NEW.legacy_ref, NEW.title, NEW.summary, NEW.body, NEW.tags, NEW.ext_text);
END;

-- 5. Flags. recursive_triggers is ON: the nested updates below name only review_required, which only
-- trg_entries_bu_review_flag watches, and it lets 0 -> 1 pass.
CREATE TRIGGER trg_entries_bu_review_flag BEFORE UPDATE OF review_required ON entries
WHEN OLD.review_required = 1 AND NEW.review_required IS NOT 1
BEGIN SELECT RAISE(ABORT, 'EKB:IMMUTABLE:review_required stays on'); END;

-- Creating a risk or a security finding, or a blocking precondition in the global database (was FR-c).
CREATE TRIGGER trg_entries_ai_review AFTER INSERT ON entries
BEGIN
  UPDATE entries SET review_required = 1
   WHERE rid = NEW.rid AND (NEW.category IN ('risk','security_finding')
      OR (NEW.category = 'test_precondition' AND json_extract(NEW.ext,'$.blocking') = 1
          AND (SELECT scope FROM meta) = 'global'));
END;

-- Ruling 1: g1, gx and g6 are migration 002's gate expressions (002_governance.sql lines 42-83) unchanged, so
-- whatever needed approval at version 2 now flags. Also: any change to an owner-reviewed entry, a script check
-- on an active precondition, and a precondition made blocking in the global database.
CREATE TRIGGER trg_entries_au_review AFTER UPDATE OF rid, id, ref, category, title, summary, body, status, severity, epistemic, applies_paths, applies_versions, fingerprint, source, source_key, evidence, ext, tags, components, ext_text, content_sha, legacy_ref, revision, last_reason, created_at, created_by, updated_at, updated_by, verified_at, review_due, superseded_by, archived_at ON entries
BEGIN
  UPDATE entries SET review_required = 1
   WHERE rid = NEW.rid AND review_required = 0 AND EXISTS (
     SELECT 1 FROM (SELECT
    (NEW.status IS NOT OLD.status AND EXISTS (SELECT 1 FROM lifecycle_transitions
       WHERE category = OLD.category AND from_status = OLD.status AND to_status = NEW.status
         AND (requires_approval = 'always'
              OR (requires_approval = 'if_blocking' AND json_extract(OLD.ext,'$.blocking') = 1)
              OR (requires_approval = 'if_accepted' AND OLD.status = 'accepted')
              OR (OLD.epistemic = 'approved' AND system_only = 0)))) AS g1,
    CASE
      WHEN (CASE NEW.severity WHEN 'critical' THEN 5 WHEN 'high' THEN 4 WHEN 'medium' THEN 3 WHEN 'low' THEN 2 WHEN 'info' THEN 1 ELSE 0 END)
         < (CASE OLD.severity WHEN 'critical' THEN 5 WHEN 'high' THEN 4 WHEN 'medium' THEN 3 WHEN 'low' THEN 2 WHEN 'info' THEN 1 ELSE 0 END)
        THEN 'G2 severity lowered'
      WHEN OLD.category = 'test_precondition' AND json_extract(OLD.ext,'$.blocking') = 1
       AND (json_extract(NEW.ext,'$.blocking') IS NOT 1
            OR (NEW.ext -> '$.check') IS NOT (OLD.ext -> '$.check')
            OR (NEW.ext -> '$.test_suite') IS NOT (OLD.ext -> '$.test_suite')
            OR NEW.applies_paths IS NOT OLD.applies_paths
            OR (OLD.archived_at IS NULL AND NEW.archived_at IS NOT NULL)
            OR (OLD.superseded_by IS NULL AND NEW.superseded_by IS NOT NULL))
        THEN 'G3 blocking precondition weakened'
      WHEN OLD.category = 'risk' AND OLD.status = 'accepted'
       AND ((NEW.ext -> '$.scope') IS NOT (OLD.ext -> '$.scope')
            OR (NEW.ext -> '$.acceptance_rationale') IS NOT (OLD.ext -> '$.acceptance_rationale')
            OR (OLD.archived_at IS NULL AND NEW.archived_at IS NOT NULL)
            OR (OLD.superseded_by IS NULL AND NEW.superseded_by IS NOT NULL))
        THEN 'G4 accepted risk changed'
      WHEN OLD.category = 'decision' AND OLD.status = 'accepted'
       AND ((OLD.archived_at IS NULL AND NEW.archived_at IS NOT NULL)
            OR (OLD.superseded_by IS NULL AND NEW.superseded_by IS NOT NULL))
        THEN 'G5 accepted decision archived or superseded'
      WHEN json_extract(OLD.ext,'$.blocking') = 1 AND json_extract(NEW.ext,'$.blocking') IS NOT 1
       AND EXISTS (SELECT 1 FROM lifecycle_transitions WHERE category = OLD.category AND requires_approval = 'if_blocking')
        THEN 'G7 blocking cleared'
      WHEN OLD.category IN ('known_issue','open_issue','security_finding')
       AND (NEW.archived_at IS NOT NULL OR NEW.superseded_by IS NOT NULL)
       AND NEW.status NOT IN ('closed','wont_fix','verified')
       AND NOT ((OLD.archived_at IS NOT NULL OR OLD.superseded_by IS NOT NULL)
                AND OLD.status NOT IN ('closed','wont_fix','verified'))
        THEN 'G8 unresolved issue archived or superseded'
      WHEN OLD.epistemic = 'approved'
       AND (NEW.content_sha IS NOT OLD.content_sha OR NEW.epistemic IS NOT 'approved')
        THEN 'G9 approved entry changed'
    END AS gx,
    (NEW.epistemic = 'approved' AND OLD.epistemic IS NOT 'approved') AS g6)
      WHERE g1 OR g6 OR gx IS NOT NULL
         OR (OLD.reviewed_by = 'owner' AND OLD.reviewed_revision = OLD.revision)
         OR (NEW.category = 'test_precondition' AND NEW.status = 'active'
             AND json_extract(NEW.ext,'$.check.type') = 'script'
             AND (OLD.status IS NOT 'active' OR (NEW.ext -> '$.check') IS NOT (OLD.ext -> '$.check')))
         OR (NEW.category = 'test_precondition' AND json_extract(NEW.ext,'$.blocking') = 1
             AND json_extract(OLD.ext,'$.blocking') IS NOT 1 AND (SELECT scope FROM meta) = 'global'));
END;
