-- Migration 001: tables, constraints, indexes, seed data and triggers. FTS arrives later.
-- ts_ok(x) := x GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'

CREATE TABLE meta (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  scope       TEXT NOT NULL CHECK (scope IN ('project','global')),
  project_id  TEXT NOT NULL,
  name        TEXT NOT NULL,
  created_at  TEXT NOT NULL CHECK (created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z')
);

CREATE TABLE components (
  id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
  path_globs TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(path_globs))
);

CREATE TABLE categories (
  id             TEXT PRIMARY KEY,
  ref_prefix     TEXT NOT NULL UNIQUE,
  initial_status TEXT NOT NULL
);

CREATE TABLE entries (
  rid             INTEGER PRIMARY KEY,
  id              TEXT NOT NULL UNIQUE,
  ref             TEXT NOT NULL UNIQUE,
  category        TEXT NOT NULL REFERENCES categories(id),
  title           TEXT NOT NULL CHECK (length(title) BETWEEN 3 AND 200),
  summary         TEXT NOT NULL CHECK (length(summary) <= 600),
  body            TEXT NOT NULL DEFAULT '' CHECK (length(body) <= 20000),
  status          TEXT NOT NULL,
  severity        TEXT CHECK (severity IN ('critical','high','medium','low','info')),
  epistemic       TEXT NOT NULL DEFAULT 'observation' CHECK (epistemic IN
                    ('observation','inference','recommendation','verified','approved')),
  applies_paths   TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(applies_paths)),
  applies_versions TEXT,
  fingerprint     TEXT,
  source          TEXT,
  source_key      TEXT UNIQUE,
  evidence        TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(evidence)),
  ext             TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(ext)),
  tags            TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tags)),
  components      TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(components)),
  ext_text        TEXT NOT NULL DEFAULT '',
  content_sha     TEXT NOT NULL,
  legacy_ref      TEXT,
  revision        INTEGER NOT NULL DEFAULT 1,
  last_reason     TEXT,
  created_at TEXT NOT NULL CHECK (created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'),
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL CHECK (updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'),
  updated_by TEXT NOT NULL,
  verified_at TEXT CHECK (verified_at IS NULL OR verified_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'),
  review_due TEXT CHECK (review_due IS NULL OR review_due GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'),
  superseded_by   TEXT REFERENCES entries(id),
  archived_at     TEXT CHECK (archived_at IS NULL OR archived_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'),
  ext_test_suite  TEXT GENERATED ALWAYS AS (json_extract(ext,'$.test_suite')) VIRTUAL,
  CHECK (json_type(ext,'$.blocking') IS NULL OR json_type(ext,'$.blocking') IN ('true','false'))
);
CREATE INDEX ix_entries_scope  ON entries(category, status) WHERE archived_at IS NULL;
CREATE INDEX ix_entries_fp     ON entries(category, fingerprint);
CREATE INDEX ix_entries_review ON entries(review_due) WHERE archived_at IS NULL;
CREATE INDEX ix_entries_suite  ON entries(ext_test_suite) WHERE category = 'test_precondition';

CREATE TABLE revisions (
  entry_id TEXT NOT NULL REFERENCES entries(id), revision INTEGER NOT NULL,
  snapshot TEXT NOT NULL CHECK (json_valid(snapshot)),
  changed_at TEXT NOT NULL CHECK (changed_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'),
  changed_by TEXT NOT NULL, reason TEXT, PRIMARY KEY (entry_id, revision)
);

CREATE TABLE relationships (
  from_id TEXT NOT NULL REFERENCES entries(id),
  to_id TEXT REFERENCES entries(id),
  to_global_id TEXT,
  type TEXT NOT NULL CHECK (type IN ('relates_to','duplicates','supersedes','caused_by',
       'mitigates','resolves','blocks','verified_by','derived_from')),
  note TEXT,
  created_at TEXT NOT NULL CHECK (created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'),
  created_by TEXT NOT NULL,
  CHECK ((to_id IS NULL) <> (to_global_id IS NULL)),
  UNIQUE (from_id, to_id, to_global_id, type), CHECK (from_id IS NOT to_id)
);

CREATE TABLE lifecycle_transitions (
  category TEXT NOT NULL REFERENCES categories(id), from_status TEXT NOT NULL, to_status TEXT NOT NULL,
  requires_approval TEXT NOT NULL CHECK (requires_approval IN ('never','always','if_blocking','if_accepted')),
  system_only INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (category, from_status, to_status)
);

CREATE TABLE approvals (
  id          INTEGER PRIMARY KEY,
  entry_id    TEXT NOT NULL REFERENCES entries(id),
  revision    INTEGER NOT NULL,
  base_sha    TEXT NOT NULL,
  result_sha  TEXT,
  kind        TEXT NOT NULL CHECK (kind IN ('transition','governed_edit','gate_override')),
  to_status   TEXT,
  decision    TEXT NOT NULL CHECK (decision IN ('approve','reject')),
  approver    TEXT NOT NULL, rationale TEXT NOT NULL,
  scope       TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(scope)),
  expires_at  TEXT CHECK (expires_at IS NULL OR expires_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'),
  approved_at TEXT NOT NULL CHECK (approved_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'),
  used_at     TEXT CHECK (used_at IS NULL OR used_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z')
);

CREATE TABLE audit_events (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL CHECK (at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'),
  actor TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('mcp','cli','hook','migration')),
  entry_id TEXT, action TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail))
);

CREATE TABLE consultation_events (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL CHECK (at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'),
  session_id TEXT NOT NULL, agent_id TEXT, agent_type TEXT,
  tool TEXT NOT NULL, stage TEXT, role TEXT,
  query TEXT NOT NULL CHECK (json_valid(query)),
  returned TEXT NOT NULL CHECK (json_valid(returned)),
  blocking TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(blocking)),
  overflow INTEGER NOT NULL DEFAULT 0,
  git_head TEXT,
  expires_at TEXT NOT NULL CHECK (expires_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z')
);
CREATE INDEX ix_consult_session ON consultation_events(session_id, tool, at);

CREATE TABLE workflow_runs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('test','audit','qa','build','gate')),
  suite TEXT, command TEXT, session_id TEXT, git_branch TEXT, git_commit TEXT,
  started_at TEXT NOT NULL CHECK (started_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'),
  finished_at TEXT CHECK (finished_at IS NULL OR finished_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'),
  result TEXT CHECK (result IN ('pass','fail','blocked','error','unknown')),
  precondition_results TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(precondition_results)),
  failure_class TEXT CHECK (failure_class IN
    ('app_defect','test_defect','environment','invalid_assumption','known_limitation')),
  summary TEXT
);

-- Seeds
INSERT INTO categories (id, ref_prefix, initial_status) VALUES
  ('known_issue','KI','open'), ('open_issue','OI','open'), ('security_finding','SF','open'),
  ('risk','RISK','identified'), ('lesson','LL','proposed'), ('test_precondition','PC','proposed'),
  ('standard','STD','proposed'), ('procedure','PROC','proposed'), ('decision','ADR','proposed'),
  ('debt','TD','open'), ('project_memory','MEM','active'), ('handoff','HO','open');

-- Issues. Closing is approval-gated only for security findings.
INSERT INTO lifecycle_transitions (category, from_status, to_status, requires_approval)
SELECT c.id, t.column1, t.column2, t.column3 FROM categories c, (VALUES
  ('open','investigating','never'), ('investigating','confirmed','never'),
  ('confirmed','in_progress','never'), ('in_progress','resolved','never'),
  ('resolved','verified','never'),
  ('open','wont_fix','always'), ('investigating','wont_fix','always'), ('confirmed','wont_fix','always'),
  ('resolved','reopened','never'), ('verified','reopened','never'),
  ('closed','reopened','never'), ('wont_fix','reopened','never'),
  ('reopened','investigating','never')
) AS t WHERE c.id IN ('known_issue','open_issue','security_finding');
INSERT INTO lifecycle_transitions (category, from_status, to_status, requires_approval) VALUES
  ('known_issue','verified','closed','never'),
  ('open_issue','verified','closed','never'),
  ('security_finding','verified','closed','always');

-- Risk
INSERT INTO lifecycle_transitions (category, from_status, to_status, requires_approval, system_only) VALUES
  ('risk','identified','under_assessment','never',0),
  ('risk','under_assessment','mitigation_planned','never',0),
  ('risk','under_assessment','pending_acceptance','never',0),
  ('risk','mitigation_planned','mitigated','never',0),
  ('risk','mitigated','closed','always',0),
  ('risk','pending_acceptance','accepted','always',0),
  ('risk','pending_acceptance','under_assessment','never',0),
  ('risk','accepted','expired','never',1),
  ('risk','accepted','reopened','never',1),
  ('risk','mitigated','reopened','never',1),
  ('risk','accepted','closed','always',0),
  ('risk','expired','under_assessment','never',0),
  ('risk','reopened','under_assessment','never',0);

-- Lesson, test_precondition, standard, procedure
INSERT INTO lifecycle_transitions (category, from_status, to_status, requires_approval)
SELECT c.id, t.column1, t.column2, t.column3 FROM categories c, (VALUES
  ('proposed','verified','never'), ('verified','active','never'), ('verified','deprecated','never'),
  ('active','deprecated','if_blocking'), ('active','superseded','if_blocking')
) AS t WHERE c.id IN ('lesson','test_precondition','standard','procedure');

INSERT INTO lifecycle_transitions (category, from_status, to_status, requires_approval) VALUES
  ('decision','proposed','accepted','never'),
  ('decision','proposed','rejected','never'),
  ('decision','accepted','deprecated','if_accepted'),
  ('decision','accepted','superseded','if_accepted'),
  ('debt','open','planned','never'),
  ('debt','planned','in_progress','never'),
  ('debt','in_progress','resolved','never'),
  ('debt','resolved','closed','never'),
  ('debt','open','wont_fix','always'),
  ('debt','planned','wont_fix','always'),
  ('project_memory','active','deprecated','never'),
  ('project_memory','active','superseded','never'),
  ('handoff','open','in_progress','never'),
  ('handoff','in_progress','closed','never'),
  ('handoff','open','closed','never'),
  ('handoff','open','superseded','never'),
  ('handoff','in_progress','superseded','never');

-- Triggers: governance on insert, lifecycle on update, immutable history.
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
END;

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
   WHERE ((NEW.status = 'verified' AND NEW.category IN ('known_issue','open_issue','security_finding'))
          OR (NEW.epistemic = 'verified' AND OLD.epistemic IS NOT 'verified'))
     AND NOT (json_type(NEW.evidence) = 'array'
              AND EXISTS (SELECT 1 FROM json_each(NEW.evidence) WHERE json_extract(value,'$.kind') = 'verification'));
END;

CREATE TRIGGER trg_entries_ai AFTER INSERT ON entries
BEGIN
  INSERT INTO revisions (entry_id, revision, snapshot, changed_at, changed_by, reason)
  VALUES (NEW.id, NEW.revision, json_object('rid', NEW.rid, 'id', NEW.id, 'ref', NEW.ref, 'category', NEW.category, 'title', NEW.title, 'summary', NEW.summary, 'body', NEW.body, 'status', NEW.status, 'severity', NEW.severity, 'epistemic', NEW.epistemic, 'applies_paths', NEW.applies_paths, 'applies_versions', NEW.applies_versions, 'fingerprint', NEW.fingerprint, 'source', NEW.source, 'source_key', NEW.source_key, 'evidence', NEW.evidence, 'ext', NEW.ext, 'tags', NEW.tags, 'components', NEW.components, 'ext_text', NEW.ext_text, 'content_sha', NEW.content_sha, 'legacy_ref', NEW.legacy_ref, 'revision', NEW.revision, 'last_reason', NEW.last_reason, 'created_at', NEW.created_at, 'created_by', NEW.created_by, 'updated_at', NEW.updated_at, 'updated_by', NEW.updated_by, 'verified_at', NEW.verified_at, 'review_due', NEW.review_due, 'superseded_by', NEW.superseded_by, 'archived_at', NEW.archived_at), NEW.updated_at, NEW.updated_by, NEW.last_reason);
END;

CREATE TRIGGER trg_entries_au AFTER UPDATE ON entries
BEGIN
  INSERT INTO revisions (entry_id, revision, snapshot, changed_at, changed_by, reason)
  VALUES (NEW.id, NEW.revision, json_object('rid', NEW.rid, 'id', NEW.id, 'ref', NEW.ref, 'category', NEW.category, 'title', NEW.title, 'summary', NEW.summary, 'body', NEW.body, 'status', NEW.status, 'severity', NEW.severity, 'epistemic', NEW.epistemic, 'applies_paths', NEW.applies_paths, 'applies_versions', NEW.applies_versions, 'fingerprint', NEW.fingerprint, 'source', NEW.source, 'source_key', NEW.source_key, 'evidence', NEW.evidence, 'ext', NEW.ext, 'tags', NEW.tags, 'components', NEW.components, 'ext_text', NEW.ext_text, 'content_sha', NEW.content_sha, 'legacy_ref', NEW.legacy_ref, 'revision', NEW.revision, 'last_reason', NEW.last_reason, 'created_at', NEW.created_at, 'created_by', NEW.created_by, 'updated_at', NEW.updated_at, 'updated_by', NEW.updated_by, 'verified_at', NEW.verified_at, 'review_due', NEW.review_due, 'superseded_by', NEW.superseded_by, 'archived_at', NEW.archived_at), NEW.updated_at, NEW.updated_by, NEW.last_reason);
END;

CREATE TRIGGER trg_entries_no_delete BEFORE DELETE ON entries
BEGIN SELECT RAISE(ABORT, 'EKB:IMMUTABLE:entries rows cannot be deleted'); END;

CREATE TRIGGER trg_revisions_no_update BEFORE UPDATE ON revisions
BEGIN SELECT RAISE(ABORT, 'EKB:IMMUTABLE:revisions rows cannot be updated'); END;

CREATE TRIGGER trg_revisions_no_delete BEFORE DELETE ON revisions
BEGIN SELECT RAISE(ABORT, 'EKB:IMMUTABLE:revisions rows cannot be deleted'); END;

CREATE TRIGGER trg_audit_events_no_update BEFORE UPDATE ON audit_events
BEGIN SELECT RAISE(ABORT, 'EKB:IMMUTABLE:audit_events rows cannot be updated'); END;

CREATE TRIGGER trg_audit_events_no_delete BEFORE DELETE ON audit_events
BEGIN SELECT RAISE(ABORT, 'EKB:IMMUTABLE:audit_events rows cannot be deleted'); END;

CREATE TRIGGER trg_meta_no_update BEFORE UPDATE ON meta
BEGIN SELECT RAISE(ABORT, 'EKB:IMMUTABLE:meta rows cannot be updated'); END;

CREATE TRIGGER trg_meta_no_delete BEFORE DELETE ON meta
BEGIN SELECT RAISE(ABORT, 'EKB:IMMUTABLE:meta rows cannot be deleted'); END;

-- INSERT OR REPLACE deletes the conflicting row without firing DELETE triggers, so guard inserts too.
CREATE TRIGGER trg_revisions_bi BEFORE INSERT ON revisions
BEGIN
  SELECT RAISE(ABORT, 'EKB:IMMUTABLE:revisions rows cannot be replaced')
   WHERE EXISTS (SELECT 1 FROM revisions WHERE entry_id = NEW.entry_id AND revision = NEW.revision);
  -- Only the entry's current revision may be recorded, so a forged future row cannot block later updates.
  SELECT RAISE(ABORT, 'EKB:IMMUTABLE:revisions rows record only the current entry revision')
   WHERE NEW.revision IS NOT (SELECT revision FROM entries WHERE id = NEW.entry_id);
END;

CREATE TRIGGER trg_audit_events_bi BEFORE INSERT ON audit_events
BEGIN
  SELECT RAISE(ABORT, 'EKB:IMMUTABLE:audit_events rows cannot be replaced')
   WHERE NEW.id IS NOT NULL AND EXISTS (SELECT 1 FROM audit_events WHERE id = NEW.id);
END;

CREATE TRIGGER trg_meta_bi BEFORE INSERT ON meta
BEGIN
  SELECT RAISE(IGNORE) WHERE EXISTS (SELECT 1 FROM meta);
END;

-- Governed changes (G1-G6) need a matching, unused, unexpired approval bound to the entry's
-- revision and content. g1 and gx below are computed identically in the BEFORE and AFTER
-- triggers: BEFORE refuses, AFTER consumes the one approval that authorized the change.
--   g1: the status transition's requires_approval applies.
--   gx: the first of G2-G5, G7, G8 that applies, as its error detail, else NULL.
--   G7: ext.blocking true -> not true, for any category with an if_blocking transition (R10).
--   G8: an issue that ends up archived or superseded while not closed, wont_fix or verified, and was
--       not already in that state (R11). So reopening an archived issue needs it unarchived first.
--   g6: epistemic becomes 'approved'. Content sha does not cover epistemic, so G6 is authorized only
--       alone, with content unchanged (a governed_edit with result_sha = OLD.content_sha).
-- Any combination of g1, gx and g6 is refused: each approval authorizes exactly one governed change.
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
              OR (requires_approval = 'if_accepted' AND OLD.status = 'accepted')))) AS g1,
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

-- Consume the lowest-id approval that authorized this update (none for an ungoverned update).
CREATE TRIGGER trg_entries_au_approval AFTER UPDATE ON entries
BEGIN
  UPDATE approvals SET used_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = (
    SELECT a.id FROM approvals a, (SELECT
      (NEW.status IS NOT OLD.status AND EXISTS (SELECT 1 FROM lifecycle_transitions
         WHERE category = OLD.category AND from_status = OLD.status AND to_status = NEW.status
           AND (requires_approval = 'always'
                OR (requires_approval = 'if_blocking' AND json_extract(OLD.ext,'$.blocking') = 1)
                OR (requires_approval = 'if_accepted' AND OLD.status = 'accepted')))) AS g1,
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
      END AS gx,
      (NEW.epistemic = 'approved' AND OLD.epistemic IS NOT 'approved') AS g6) g
    WHERE a.entry_id = OLD.id AND a.revision = OLD.revision AND a.base_sha = OLD.content_sha
      AND a.decision = 'approve' AND a.used_at IS NULL
      AND (a.expires_at IS NULL OR a.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      AND ((g.g1 AND a.kind = 'transition' AND a.to_status = NEW.status)
           OR (NOT g.g1 AND (g.gx IS NOT NULL OR g.g6) AND a.kind = 'governed_edit' AND a.result_sha = NEW.content_sha))
    ORDER BY a.id LIMIT 1);
END;

-- Approvals are write-once; the only permitted update is the consumption above (used_at NULL -> value).
CREATE TRIGGER trg_approvals_bu BEFORE UPDATE ON approvals
BEGIN
  SELECT RAISE(ABORT, 'EKB:IMMUTABLE:approvals rows cannot be updated')
   WHERE NOT (OLD.used_at IS NULL AND NEW.used_at IS NOT NULL
     AND NEW.id IS OLD.id AND NEW.entry_id IS OLD.entry_id AND NEW.revision IS OLD.revision
     AND NEW.base_sha IS OLD.base_sha AND NEW.result_sha IS OLD.result_sha AND NEW.kind IS OLD.kind
     AND NEW.to_status IS OLD.to_status AND NEW.decision IS OLD.decision AND NEW.approver IS OLD.approver
     AND NEW.rationale IS OLD.rationale AND NEW.scope IS OLD.scope AND NEW.expires_at IS OLD.expires_at
     AND NEW.approved_at IS OLD.approved_at);
END;

CREATE TRIGGER trg_approvals_no_delete BEFORE DELETE ON approvals
BEGIN SELECT RAISE(ABORT, 'EKB:IMMUTABLE:approvals rows cannot be deleted'); END;

CREATE TRIGGER trg_approvals_bi BEFORE INSERT ON approvals
BEGIN
  SELECT RAISE(ABORT, 'EKB:IMMUTABLE:approvals rows cannot be replaced')
   WHERE NEW.id IS NOT NULL AND EXISTS (SELECT 1 FROM approvals WHERE id = NEW.id);
END;

CREATE VIRTUAL TABLE entries_fts USING fts5(
  ref, legacy_ref, title, summary, body, tags, ext_text,
  content='entries', content_rowid='rid',
  tokenize = "unicode61 remove_diacritics 2 tokenchars '_'"
);

CREATE TRIGGER trg_entries_fts_ai AFTER INSERT ON entries
BEGIN
  INSERT INTO entries_fts(rowid, ref, legacy_ref, title, summary, body, tags, ext_text)
  VALUES (NEW.rid, NEW.ref, NEW.legacy_ref, NEW.title, NEW.summary, NEW.body, NEW.tags, NEW.ext_text);
END;

CREATE TRIGGER trg_entries_fts_au AFTER UPDATE ON entries
BEGIN
  INSERT INTO entries_fts(entries_fts, rowid, ref, legacy_ref, title, summary, body, tags, ext_text)
  VALUES ('delete', OLD.rid, OLD.ref, OLD.legacy_ref, OLD.title, OLD.summary, OLD.body, OLD.tags, OLD.ext_text);
  INSERT INTO entries_fts(rowid, ref, legacy_ref, title, summary, body, tags, ext_text)
  VALUES (NEW.rid, NEW.ref, NEW.legacy_ref, NEW.title, NEW.summary, NEW.body, NEW.tags, NEW.ext_text);
END;
