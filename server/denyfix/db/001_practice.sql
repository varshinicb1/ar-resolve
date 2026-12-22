-- DenyFix practice database (ADR 0130). One database per practice: nothing here names another
-- practice, and the scope check runs before this database is opened.

CREATE TABLE dfx_batches (
  batch_id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('claims','fees','appeal_rules')),
  source_name TEXT NOT NULL, source_sha256 TEXT NOT NULL, rows_total INTEGER NOT NULL,
  accepted INTEGER NOT NULL, rejected INTEGER NOT NULL, unchanged INTEGER NOT NULL, updated INTEGER NOT NULL,
  control_totals TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL,
  UNIQUE (kind, source_sha256)
);

CREATE TABLE dfx_rejections (
  batch_id TEXT NOT NULL REFERENCES dfx_batches, line INTEGER NOT NULL, reasons TEXT NOT NULL,
  PRIMARY KEY (batch_id, line)
);

CREATE TABLE dfx_claim_lines (
  line_key TEXT PRIMARY KEY,               -- claim_number + '#' + line_number
  claim_number TEXT NOT NULL, line_number TEXT NOT NULL, insurer TEXT NOT NULL, plan TEXT NOT NULL,
  code TEXT NOT NULL, paid_code TEXT, tooth TEXT NOT NULL, treatment_date TEXT NOT NULL, sent_date TEXT,
  decision_date TEXT, billed_cents INTEGER NOT NULL, allowed_cents INTEGER, paid_cents INTEGER,
  patient_share_cents INTEGER, other_insurance_cents INTEGER, agreed_adjustment_cents INTEGER,
  adjustment_codes TEXT NOT NULL, denial_code TEXT NOT NULL, appeal_date TEXT,
  content_sha256 TEXT NOT NULL, batch_id TEXT NOT NULL REFERENCES dfx_batches, source_name TEXT NOT NULL, source_line INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX dfx_claim_number ON dfx_claim_lines (claim_number);

CREATE TABLE dfx_fees (
  fee_key TEXT PRIMARY KEY,                -- insurer|plan|code|start
  insurer TEXT NOT NULL, plan TEXT NOT NULL, code TEXT NOT NULL, fee_cents INTEGER NOT NULL CHECK (fee_cents >= 0),
  start_date TEXT NOT NULL, end_date TEXT, batch_id TEXT NOT NULL REFERENCES dfx_batches, source_name TEXT NOT NULL, source_line INTEGER NOT NULL
);

CREATE TABLE dfx_appeal_rules (
  rule_key TEXT PRIMARY KEY,               -- insurer|plan
  insurer TEXT NOT NULL, plan TEXT NOT NULL, days INTEGER NOT NULL CHECK (days > 0), given_by TEXT NOT NULL,
  batch_id TEXT NOT NULL REFERENCES dfx_batches, source_name TEXT NOT NULL, source_line INTEGER NOT NULL
);

-- One finding per claim line, recomputed when its inputs change. evidence_sha256 covers the
-- claim line, the fee used, the appeal rule and the rule version; a review binds to it.
CREATE TABLE dfx_findings (
  finding_id TEXT PRIMARY KEY, line_key TEXT NOT NULL UNIQUE REFERENCES dfx_claim_lines,
  kind TEXT NOT NULL CHECK (kind IN ('short_payment','downcode','denial')),
  state TEXT NOT NULL CHECK (state IN ('counted','fee_needed','data_needed','appealed','no_difference')),
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0), basis TEXT, deadline TEXT,
  evaluation TEXT NOT NULL, evidence_sha256 TEXT NOT NULL, rule_id TEXT NOT NULL, rule_version INTEGER NOT NULL,
  review TEXT NOT NULL DEFAULT 'open' CHECK (review IN ('open','right','wrong','unsure')),
  reviewed_by TEXT, reviewed_at TEXT, review_reason TEXT,
  collected_cents INTEGER NOT NULL DEFAULT 0 CHECK (collected_cents >= 0),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX dfx_findings_list ON dfx_findings (review, amount_cents DESC);

-- History of every review and collection, append-only. The tenant audit chain holds the same
-- events with hashes (server/services/audit.ts).
CREATE TABLE dfx_finding_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, finding_id TEXT NOT NULL, event TEXT NOT NULL, actor_id TEXT NOT NULL,
  details TEXT NOT NULL, at TEXT NOT NULL
);
CREATE TRIGGER dfx_finding_events_no_update BEFORE UPDATE ON dfx_finding_events BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER dfx_finding_events_no_delete BEFORE DELETE ON dfx_finding_events BEGIN SELECT RAISE(ABORT, 'append-only'); END;
