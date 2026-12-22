-- DenyFix phase 2 (ADR 0131): daily feed, alerts, appeal drafts, scanned letters.

-- 2.1 One row per day of the daily export. A day is "received" even when the export had no new
-- lines: an empty file proves the export ran. batch_id is the batch that holds the file's lines.
CREATE TABLE dfx_feed_days (
  feed_date TEXT PRIMARY KEY, source_name TEXT NOT NULL, source_sha256 TEXT NOT NULL, batch_id TEXT REFERENCES dfx_batches,
  lines INTEGER NOT NULL, new_lines INTEGER NOT NULL, changed_lines INTEGER NOT NULL, unchanged_lines INTEGER NOT NULL,
  rejected_lines INTEGER NOT NULL, received_by TEXT NOT NULL, received_at TEXT NOT NULL
);

-- Alerts a person must see, raised once each (alert_key is unique: e.g. missed_day|2026-12-20).
CREATE TABLE dfx_alerts (
  alert_id TEXT PRIMARY KEY, alert_key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL CHECK (kind IN ('missed_day')),
  subject_date TEXT, message TEXT NOT NULL, raised_at TEXT NOT NULL,
  closed_by TEXT, closed_at TEXT, close_reason TEXT
);

-- 2.3 Appeal drafts. Each edit is a new version with its own hash; approval binds to that hash and
-- to the finding's evidence hash, and is void when either changes. Sending is a hand-off record
-- only in phase 2 (nothing leaves the system).
CREATE TABLE dfx_appeal_drafts (
  draft_id TEXT PRIMARY KEY, finding_id TEXT NOT NULL REFERENCES dfx_findings, version INTEGER NOT NULL,
  body TEXT NOT NULL, facts TEXT NOT NULL, draft_sha256 TEXT NOT NULL, evidence_sha256 TEXT NOT NULL, template_version INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('draft','approved','sent','replaced')),
  created_by TEXT NOT NULL, created_at TEXT NOT NULL,
  approved_by TEXT, approved_at TEXT, approved_sha256 TEXT,
  sent_by TEXT, sent_at TEXT, handoff_ref TEXT,
  UNIQUE (finding_id, version)
);

-- 2.4 Scanned letters. The text came from a scan and is untrusted evidence. Amounts read from it
-- wait as 'unchecked' until a person confirms or corrects each one; only checked values reach a
-- claim line and the totals.
CREATE TABLE dfx_letters (
  letter_id TEXT PRIMARY KEY, source_name TEXT NOT NULL, text_sha256 TEXT NOT NULL UNIQUE, text TEXT NOT NULL,
  reader TEXT NOT NULL, claim_number TEXT, line_key TEXT, state TEXT NOT NULL CHECK (state IN ('to_check','applied','not_matched')),
  received_by TEXT NOT NULL, received_at TEXT NOT NULL
);
CREATE TABLE dfx_letter_fields (
  letter_id TEXT NOT NULL REFERENCES dfx_letters, field TEXT NOT NULL CHECK (field IN ('allowed','paid','patient_share','denial_code','decision_date')),
  read_value TEXT NOT NULL, read_text TEXT NOT NULL, confidence REAL NOT NULL,
  check_state TEXT NOT NULL DEFAULT 'unchecked' CHECK (check_state IN ('unchecked','confirmed','corrected')),
  checked_value TEXT, checked_by TEXT, checked_at TEXT,
  PRIMARY KEY (letter_id, field)
);
