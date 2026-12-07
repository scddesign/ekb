-- Migration 002: approved-entry freeze (T3e), verification governance (T3f), approvals.authorized_until.
-- Each recreated trigger is the 001 body with only the change named in its comment.

-- Ruling 2: authorized_until is how long the approved thing stays in force; expires_at is the approval window only.
ALTER TABLE approvals ADD COLUMN authorized_until TEXT
  CHECK (authorized_until IS NULL OR authorized_until GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z');

-- Approvals are write-once: drop the guard, carry the acceptance expiry of used acceptances over, then
-- recreate the guard with authorized_until frozen too.
DROP TRIGGER trg_approvals_bu;
UPDATE approvals SET authorized_until = expires_at
 WHERE kind = 'transition' AND to_status = 'accepted' AND used_at IS NOT NULL AND expires_at IS NOT NULL;
CREATE TRIGGER trg_approvals_bu BEFORE UPDATE ON approvals
BEGIN
  SELECT RAISE(ABORT, 'EKB:IMMUTABLE:approvals rows cannot be updated')
   WHERE NOT (OLD.used_at IS NULL AND NEW.used_at IS NOT NULL
     AND NEW.id IS OLD.id AND NEW.entry_id IS OLD.entry_id AND NEW.revision IS OLD.revision
     AND NEW.base_sha IS OLD.base_sha AND NEW.result_sha IS OLD.result_sha AND NEW.kind IS OLD.kind
     AND NEW.to_status IS OLD.to_status AND NEW.decision IS OLD.decision AND NEW.approver IS OLD.approver
     AND NEW.rationale IS OLD.rationale AND NEW.scope IS OLD.scope AND NEW.expires_at IS OLD.expires_at
     AND NEW.authorized_until IS OLD.authorized_until
     AND NEW.approved_at IS OLD.approved_at);
END;

-- T3e (ruling 10). g1: every non-system transition of an approved entry needs a transition approval.
--   G9: an approved entry whose content changes or that leaves approved needs a governed_edit approval.
-- System transitions (system_only = 1) stay exempt, so reassessment still reopens an approved risk (spec 5.3).
DROP TRIGGER trg_entries_bu_approval;
CREATE TRIGGER trg_entries_bu_approval BEFORE UPDATE ON entries
BEGIN
  SELECT RAISE(ABORT, 'EKB:APPROVAL_REQUIRED:' || CASE
      WHEN g1 AND (gx IS NOT NULL OR g6) THEN 'G1 transition ' || OLD.category || ' ' || OLD.status || '->'
           || NEW.status || ' combined with ' || coalesce(gx, 'G6 epistemic approved') || '; make them separate updates'
      WHEN g6 AND gx IS NOT NULL THEN 'G6 epistemic approved combined with ' || gx || '; make them separate updates'
      WHEN g1 AND NEW.content_sha IS NOT OLD.content_sha THEN 'G1 transition ' || OLD.category || ' '
           || OLD.status || '->' || NEW.status || ' content changed'
      WHEN g6 AND NEW.content_sha IS NOT OLD.content_sha THEN 'G6 epistemic approved content changed'
      WHEN g1 THEN 'G1 transition ' || OLD.category || ' ' || OLD.status || '->' || NEW.status
      WHEN g6 THEN 'G6 epistemic approved'
      ELSE gx END)
  FROM (SELECT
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
  WHERE (g1 OR g6 OR gx IS NOT NULL) AND NOT (
    (g1 AND NOT g6 AND gx IS NULL AND NEW.content_sha IS OLD.content_sha AND EXISTS (SELECT 1 FROM approvals
       WHERE entry_id = OLD.id AND revision = OLD.revision AND base_sha = OLD.content_sha
         AND decision = 'approve' AND used_at IS NULL
         AND (expires_at IS NULL OR expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now'))
         AND kind = 'transition' AND to_status = NEW.status))
    OR (NOT g1 AND ((gx IS NOT NULL AND NOT g6) OR (g6 AND gx IS NULL AND NEW.content_sha IS OLD.content_sha))
        AND EXISTS (SELECT 1 FROM approvals
       WHERE entry_id = OLD.id AND revision = OLD.revision AND base_sha = OLD.content_sha
         AND decision = 'approve' AND used_at IS NULL
         AND (expires_at IS NULL OR expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now'))
         AND kind = 'governed_edit' AND result_sha = NEW.content_sha)));
END;

DROP TRIGGER trg_entries_au_approval;
CREATE TRIGGER trg_entries_au_approval AFTER UPDATE ON entries
BEGIN
  UPDATE approvals SET used_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = (
    SELECT a.id FROM approvals a, (SELECT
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
      (NEW.epistemic = 'approved' AND OLD.epistemic IS NOT 'approved') AS g6) g
    WHERE a.entry_id = OLD.id AND a.revision = OLD.revision AND a.base_sha = OLD.content_sha
      AND a.decision = 'approve' AND a.used_at IS NULL
      AND (a.expires_at IS NULL OR a.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      AND ((g.g1 AND a.kind = 'transition' AND a.to_status = NEW.status)
           OR (NOT g.g1 AND (g.gx IS NOT NULL OR g.g6) AND a.kind = 'governed_edit' AND a.result_sha = NEW.content_sha))
    ORDER BY a.id LIMIT 1);
END;

-- T3f (ruling 9). A new entry cannot carry verification evidence.
DROP TRIGGER trg_entries_bi;
CREATE TRIGGER trg_entries_bi BEFORE INSERT ON entries
BEGIN
  SELECT RAISE(ABORT, 'EKB:INITIAL_STATUS:status must be the category initial status')
   WHERE EXISTS (SELECT 1 FROM categories WHERE id = NEW.category)  -- unknown category is left to the FK
     AND NEW.status IS NOT (SELECT initial_status FROM categories WHERE id = NEW.category);
  SELECT RAISE(ABORT, 'EKB:EPISTEMIC:a new entry cannot be verified or approved')
   WHERE NEW.epistemic IN ('verified','approved');
  SELECT RAISE(ABORT, 'EKB:RISK_APPROVAL_FIELDS:a new risk cannot carry approver or approval_date')
   WHERE NEW.category = 'risk'
     AND (json_type(NEW.ext,'$.approver') IS NOT NULL OR json_type(NEW.ext,'$.approval_date') IS NOT NULL);
  SELECT RAISE(ABORT, 'EKB:REVISION:a new entry must have revision 1') WHERE NEW.revision <> 1;
  SELECT RAISE(ABORT, 'EKB:INVALID_JSON:duplicate key in ext')
   WHERE EXISTS (SELECT 1 FROM json_tree(NEW.ext) GROUP BY parent, key HAVING count(*) > 1);
  SELECT RAISE(ABORT, 'EKB:CONTENT_SHA:content_sha does not match the content')
   WHERE NEW.content_sha IS NOT ekb_content_sha(NEW.category, NEW.ref, NEW.title, NEW.summary, NEW.body, NEW.severity, NEW.applies_paths, NEW.applies_versions, NEW.ext, NEW.evidence, NEW.tags, NEW.components, NEW.superseded_by, NEW.archived_at);
  SELECT RAISE(ABORT, 'EKB:VALIDATION:a new entry cannot carry verification evidence')
   WHERE EXISTS (SELECT 1 FROM json_each(NEW.evidence) WHERE json_extract(value,'$.kind') = 'verification');
END;

-- T3f (ruling 9). verified needs the latest verification item to be a pass, checked on the move into
-- verified (T1a), so a later fail is recorded without changing the status; recorded verification items
-- cannot be changed or removed (they keep their relative order; new ones may follow).
DROP TRIGGER trg_entries_bu;
CREATE TRIGGER trg_entries_bu BEFORE UPDATE ON entries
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
