// DenyFix findings (ADR 0130, requirements 1.3 to 1.6): recompute from stored lines, the work
// list, proof, review (right, wrong or unsure, with a reason), collection, and the three totals.
import { type Db, all, one, run } from '../db/db.ts';
import { conflict, hashJson, invalid, newId, notFound, nowIso } from '../util.ts';
import { requirePerm, type Scope } from '../services/auth.ts';
import { audit } from '../services/audit.ts';
import { evaluate, type AppealRule, type ClaimLine, type Evaluation, type Fee } from '../../shared/denyfix/rule.ts';
import { ptx } from './store.ts';
import { localNow } from './feed.ts';
import { addDays } from '../../shared/denyfix/values.ts';
import { DEADLINES, urgencyOf } from '../../shared/denyfix/deadlines.ts';

interface LineRow {
  line_key: string; claim_number: string; line_number: string; insurer: string; plan: string; code: string; paid_code: string | null; tooth: string;
  treatment_date: string; sent_date: string | null; decision_date: string | null; billed_cents: number; allowed_cents: number | null; paid_cents: number | null;
  patient_share_cents: number | null; other_insurance_cents: number | null; agreed_adjustment_cents: number | null; adjustment_codes: string; denial_code: string;
  appeal_date: string | null; content_sha256: string; batch_id: string; source_name: string; source_line: number;
}

interface FindingRow {
  finding_id: string; line_key: string; kind: string; state: string; amount_cents: number; basis: string | null; deadline: string | null; evaluation: string;
  evidence_sha256: string; rule_id: string; rule_version: number; review: string; reviewed_by: string | null; reviewed_at: string | null; review_reason: string | null;
  collected_cents: number; created_at: string; updated_at: string;
}

const toLine = (r: LineRow): ClaimLine => ({
  claimNumber: r.claim_number, lineNumber: r.line_number, insurer: r.insurer, plan: r.plan, code: r.code, paidCode: r.paid_code, tooth: r.tooth,
  treatmentDate: r.treatment_date, sentDate: r.sent_date, decisionDate: r.decision_date, billedCents: r.billed_cents, allowedCents: r.allowed_cents,
  paidCents: r.paid_cents, patientShareCents: r.patient_share_cents, otherInsuranceCents: r.other_insurance_cents, agreedAdjustmentCents: r.agreed_adjustment_cents,
  adjustmentCodes: r.adjustment_codes, denialCode: r.denial_code, appealDate: r.appeal_date, source: { file: r.source_name, line: r.source_line, batchId: r.batch_id },
});

function loadFees(practice: Db): Fee[] {
  return all<{ insurer: string; plan: string; code: string; fee_cents: number; start_date: string; end_date: string | null; source_name: string; source_line: number; batch_id: string }>(practice,
    'SELECT insurer, plan, code, fee_cents, start_date, end_date, source_name, source_line, batch_id FROM dfx_fees')
    .map((f) => ({ insurer: f.insurer, plan: f.plan, code: f.code, feeCents: f.fee_cents, start: f.start_date, end: f.end_date, source: { file: f.source_name, line: f.source_line, batchId: f.batch_id } }));
}

function loadAppealRules(practice: Db): AppealRule[] {
  return all<{ insurer: string; plan: string; days: number; given_by: string; source_name: string; source_line: number; batch_id: string }>(practice,
    'SELECT insurer, plan, days, given_by, source_name, source_line, batch_id FROM dfx_appeal_rules')
    .map((r) => ({ insurer: r.insurer, plan: r.plan, days: r.days, givenBy: r.given_by, source: { file: r.source_name, line: r.source_line, batchId: r.batch_id } }));
}

/** Index fees by insurer|plan|code so 10,000 lines do not scan every fee. */
function feeIndex(fees: Fee[]) {
  const m = new Map<string, Fee[]>();
  for (const f of fees) { const k = `${f.insurer.trim().toLowerCase()}|${f.plan.trim().toLowerCase()}|${f.code}`; if (!m.has(k)) m.set(k, []); m.get(k)!.push(f); }
  return (l: ClaimLine) => m.get(`${l.insurer.trim().toLowerCase()}|${l.plan.trim().toLowerCase()}|${l.code}`) ?? [];
}

/** Evidence a review binds to: the line's content, the fee and appeal rule used, and the rule version. */
function evidenceHash(row: LineRow, e: Evaluation): string {
  return hashJson({ line: row.content_sha256, fee: e.fee ? [e.fee.feeCents, e.fee.start, e.fee.end, e.fee.source.batchId] : null,
    appeal: e.deadlineRule ? [e.deadlineRule.days, e.deadlineRule.plan, e.deadlineRule.source.batchId] : null, rule: [e.ruleId, e.ruleVersion, e.ruleSha256] });
}

/** Recomputes findings for the given lines (null = all). A reviewed finding whose evidence changed goes back to open. */
export function recompute(practice: Db, actorId: string, lineKeys: string[] | null): { evaluated: number; reopened: number } {
  const fees = loadFees(practice);
  const feesFor = feeIndex(fees);
  const rules = loadAppealRules(practice);
  const rows = lineKeys === null ? all<LineRow>(practice, 'SELECT * FROM dfx_claim_lines')
    : lineKeys.map((k) => one<LineRow>(practice, 'SELECT * FROM dfx_claim_lines WHERE line_key=?', k)).filter((r): r is LineRow => !!r);
  let reopened = 0;
  ptx(practice, () => {
    for (const row of rows) {
      const line = toLine(row);
      const e = evaluate(line, feesFor(line), rules);
      const ev = evidenceHash(row, e);
      const prev = one<FindingRow>(practice, 'SELECT * FROM dfx_findings WHERE line_key=?', row.line_key);
      if (prev && prev.evidence_sha256 === ev) continue;
      if (!prev && e.state === 'no_difference') continue;
      const at = nowIso();
      if (!prev) {
        run(practice, `INSERT INTO dfx_findings (finding_id, line_key, kind, state, amount_cents, basis, deadline, evaluation, evidence_sha256, rule_id, rule_version, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, newId('fnd'), row.line_key, e.kind, e.state, e.amountCents, e.basis, e.deadline, JSON.stringify(e), ev, e.ruleId, e.ruleVersion, at, at);
        continue;
      }
      const wasReviewed = prev.review !== 'open';
      run(practice, `UPDATE dfx_findings SET kind=?, state=?, amount_cents=?, basis=?, deadline=?, evaluation=?, evidence_sha256=?, rule_id=?, rule_version=?, updated_at=?,
        review=CASE WHEN ? THEN 'open' ELSE review END, reviewed_by=CASE WHEN ? THEN NULL ELSE reviewed_by END, reviewed_at=CASE WHEN ? THEN NULL ELSE reviewed_at END,
        review_reason=CASE WHEN ? THEN NULL ELSE review_reason END WHERE finding_id=?`,
        e.kind, e.state, e.amountCents, e.basis, e.deadline, JSON.stringify(e), ev, e.ruleId, e.ruleVersion, at, wasReviewed ? 1 : 0, wasReviewed ? 1 : 0, wasReviewed ? 1 : 0, wasReviewed ? 1 : 0, prev.finding_id);
      run(practice, 'INSERT INTO dfx_finding_events (finding_id, event, actor_id, details, at) VALUES (?,?,?,?,?)', prev.finding_id, 'evidence_changed', actorId,
        JSON.stringify({ from: { state: prev.state, amountCents: prev.amount_cents, review: prev.review }, to: { state: e.state, amountCents: e.amountCents } }), at);
      if (wasReviewed) reopened++;
    }
  });
  return { evaluated: rows.length, reopened };
}

// ---- reading

const LIST_COLUMNS = `f.finding_id, f.kind, f.state, f.amount_cents, f.basis, f.deadline, f.review, f.collected_cents, f.updated_at,
  l.claim_number, l.line_number, l.insurer, l.plan, l.code, l.paid_code, l.treatment_date, l.decision_date, l.denial_code, l.appeal_date`;

export type Bucket = 'found' | 'confirmed' | 'collected' | 'needs_data' | 'wrong' | 'appealed' | 'all';
const BUCKET_SQL: Record<Bucket, string> = {
  found: "f.state='counted' AND f.review<>'wrong'",
  confirmed: "f.state='counted' AND f.review='right'",
  collected: 'f.collected_cents > 0',
  needs_data: "f.state IN ('fee_needed','data_needed')",
  wrong: "f.review='wrong'",
  appealed: "f.state='appealed'",
  all: "f.state<>'no_difference'",
};

export interface ListQuery { bucket?: string; kind?: string; review?: string; q?: string; page?: number; pageSize?: number }

export function listFindings(control: Db, practice: Db, scope: Scope, q: ListQuery) {
  requirePerm(scope, 'view');
  const bucket = (q.bucket ?? 'found') as Bucket;
  if (!BUCKET_SQL[bucket]) throw invalid('Unknown bucket');
  const where = [BUCKET_SQL[bucket]];
  const params: unknown[] = [];
  if (q.kind) { if (!['short_payment', 'downcode', 'denial'].includes(q.kind)) throw invalid('Unknown kind'); where.push('f.kind=?'); params.push(q.kind); }
  if (q.review) { if (!['open', 'right', 'wrong', 'unsure'].includes(q.review)) throw invalid('Unknown review'); where.push('f.review=?'); params.push(q.review); }
  if (q.q) { where.push('(l.claim_number LIKE ? OR l.insurer LIKE ? OR l.code LIKE ?)'); const like = `%${q.q.slice(0, 40)}%`; params.push(like, like, like); }
  const pageSize = Math.max(1, Math.min(200, Number(q.pageSize) || 50));
  const page = Math.max(1, Number(q.page) || 1);
  const sql = `FROM dfx_findings f JOIN dfx_claim_lines l USING (line_key) WHERE ${where.join(' AND ')}`;
  const total = one<{ n: number; cents: number }>(practice, `SELECT count(*) n, coalesce(sum(${bucket === 'collected' ? 'f.collected_cents' : 'f.amount_cents'}),0) cents ${sql}`, ...params)!;
  // 2.2: open money whose appeal deadline falls within DEADLINES.dueSoonDays comes first, nearest
  // deadline first; then the biggest amount, then the nearest deadline (phase 1 order).
  const today = localNow().date;
  const soon = addDays(today, DEADLINES.dueSoonDays);
  const due = `(f.state='counted' AND f.review<>'wrong' AND f.collected_cents=0 AND f.deadline BETWEEN '${today}' AND '${soon}')`;
  const items = all<Record<string, unknown>>(practice, `SELECT ${LIST_COLUMNS} ${sql} ORDER BY CASE WHEN ${due} THEN 0 ELSE 1 END, CASE WHEN ${due} THEN f.deadline END,
    f.amount_cents DESC, coalesce(f.deadline,'9999-12-31'), l.claim_number, l.line_number LIMIT ? OFFSET ?`,
    ...params, pageSize, (page - 1) * pageSize).map(camel).map((i) => ({ ...i, ...urgencyOf(i.deadline as string | null, today) }) as Record<string, unknown>);
  const dueSoon = one<{ n: number }>(practice, `SELECT count(*) n FROM dfx_findings f WHERE ${due}`)!.n;
  audit(control, { tenantId: scope.tenantId, clientId: scope.clientId, actorId: scope.userId, objectType: 'dfx_worklist', objectId: bucket, eventType: 'dfx_worklist_viewed',
    details: { bucket, kind: q.kind ?? null, review: q.review ?? null, searched: !!q.q, page, shown: items.length, findingIds: items.map((i) => i.findingId) } });
  return { bucket, total: total.n, totalCents: total.cents, page, pageSize, today, dueSoonDays: DEADLINES.dueSoonDays, dueSoon, items };
}

export function findingDetail(control: Db, practice: Db, scope: Scope, findingId: string) {
  requirePerm(scope, 'view');
  const f = one<FindingRow>(practice, 'SELECT * FROM dfx_findings WHERE finding_id=?', findingId);
  if (!f) throw notFound('Finding');
  const line = one<LineRow>(practice, 'SELECT * FROM dfx_claim_lines WHERE line_key=?', f.line_key)!;
  const events = all<{ event: string; actor_id: string; details: string; at: string }>(practice, 'SELECT event, actor_id, details, at FROM dfx_finding_events WHERE finding_id=? ORDER BY seq', findingId)
    .map((e) => ({ event: e.event, actorId: e.actor_id, actorName: one<{ display_name: string }>(control, 'SELECT display_name FROM users WHERE user_id=?', e.actor_id)?.display_name ?? e.actor_id, at: e.at, details: JSON.parse(e.details) }));
  // Requirements 1.7: every view of a claim is logged with the person and the time.
  audit(control, { tenantId: scope.tenantId, clientId: scope.clientId, actorId: scope.userId, objectType: 'dfx_finding', objectId: findingId, eventType: 'dfx_claim_viewed', details: {} });
  return {
    findingId: f.finding_id, kind: f.kind, state: f.state, amountCents: f.amount_cents, basis: f.basis, deadline: f.deadline, review: f.review, reviewedBy: f.reviewed_by,
    reviewedByName: f.reviewed_by ? one<{ display_name: string }>(control, 'SELECT display_name FROM users WHERE user_id=?', f.reviewed_by)?.display_name ?? f.reviewed_by : null,
    reviewedAt: f.reviewed_at, reviewReason: f.review_reason, collectedCents: f.collected_cents, evidenceSha256: f.evidence_sha256, ruleId: f.rule_id, ruleVersion: f.rule_version,
    evaluation: JSON.parse(f.evaluation) as Evaluation, line: camel(line as unknown as Record<string, unknown>), events,
  };
}

// ---- deciding

export interface ReviewInput { decision: 'right' | 'wrong' | 'unsure'; reason: string; evidenceSha256: string }

export function reviewFinding(control: Db, practice: Db, scope: Scope, findingId: string, input: ReviewInput) {
  requirePerm(scope, 'dfx_review');
  if (!['right', 'wrong', 'unsure'].includes(input?.decision)) throw invalid('decision must be right, wrong or unsure');
  const reason = String(input.reason ?? '').trim();
  if (reason.length < 3) throw invalid('A reason is required for every decision');
  if (typeof input.evidenceSha256 !== 'string') throw invalid('evidenceSha256 is required');
  const out = ptx(practice, () => {
    const f = one<FindingRow>(practice, 'SELECT * FROM dfx_findings WHERE finding_id=?', findingId);
    if (!f) throw notFound('Finding');
    if (f.state === 'no_difference') throw conflict('nothing_to_review', 'This line no longer shows a difference');
    if (f.evidence_sha256 !== input.evidenceSha256) throw conflict('stale_review', 'The claim, fee or rule behind this finding changed after you opened it. Refresh and look again.');
    if (input.decision !== 'right' && f.collected_cents > 0) throw conflict('already_collected', 'Money was already collected on this finding; it stays right.');
    const at = nowIso();
    const changed = run(practice, 'UPDATE dfx_findings SET review=?, reviewed_by=?, reviewed_at=?, review_reason=?, updated_at=? WHERE finding_id=? AND evidence_sha256=?',
      input.decision, scope.userId, at, reason.slice(0, 500), at, findingId, input.evidenceSha256);
    if (changed !== 1) throw conflict('stale_review', 'Another change was recorded first. Refresh.');
    run(practice, 'INSERT INTO dfx_finding_events (finding_id, event, actor_id, details, at) VALUES (?,?,?,?,?)', findingId, `marked_${input.decision}`, scope.userId,
      JSON.stringify({ reason: reason.slice(0, 500), from: f.review, evidenceSha256: f.evidence_sha256, amountCents: f.amount_cents }), at);
    return { findingId, review: input.decision, previous: f.review, amountCents: f.amount_cents };
  });
  audit(control, { tenantId: scope.tenantId, clientId: scope.clientId, actorId: scope.userId, objectType: 'dfx_finding', objectId: findingId, eventType: `dfx_finding_marked_${input.decision}`,
    details: { from: out.previous, evidenceSha256: input.evidenceSha256 } });
  return { ...out, totals: totals(practice) };
}

/** Records the total collected so far on a confirmed finding (idempotent: send the running total). */
export function recordCollected(control: Db, practice: Db, scope: Scope, findingId: string, input: { collectedCents: number; note?: string }) {
  requirePerm(scope, 'dfx_collect');
  const cents = input?.collectedCents;
  if (!Number.isInteger(cents) || cents < 0) throw invalid('collectedCents must be a whole number of cents, zero or more');
  const out = ptx(practice, () => {
    const f = one<FindingRow>(practice, 'SELECT * FROM dfx_findings WHERE finding_id=?', findingId);
    if (!f) throw notFound('Finding');
    if (f.review !== 'right') throw conflict('not_confirmed', 'Only a finding marked right can collect money');
    if (cents > f.amount_cents) throw invalid(`Collected cannot exceed the finding (${f.amount_cents} cents)`);
    if (cents === f.collected_cents) return { findingId, collectedCents: cents, unchanged: true };
    const at = nowIso();
    run(practice, 'UPDATE dfx_findings SET collected_cents=?, updated_at=? WHERE finding_id=?', cents, at, findingId);
    run(practice, 'INSERT INTO dfx_finding_events (finding_id, event, actor_id, details, at) VALUES (?,?,?,?,?)', findingId, 'collected', scope.userId,
      JSON.stringify({ from: f.collected_cents, to: cents, note: String(input.note ?? '').slice(0, 300) }), at);
    return { findingId, collectedCents: cents, unchanged: false, from: f.collected_cents };
  });
  if (!out.unchanged) audit(control, { tenantId: scope.tenantId, clientId: scope.clientId, actorId: scope.userId, objectType: 'dfx_finding', objectId: findingId, eventType: 'dfx_finding_collected',
    details: { fromCents: (out as { from: number }).from, toCents: cents } });
  return { ...out, totals: totals(practice) };
}

// ---- results

export function totals(practice: Db) {
  const n = (sql: string) => one<{ n: number; c: number }>(practice, `SELECT count(*) n, coalesce(sum(amount_cents),0) c FROM dfx_findings f WHERE ${sql}`)!;
  const found = n(BUCKET_SQL.found), confirmed = n(BUCKET_SQL.confirmed);
  const collected = one<{ n: number; c: number }>(practice, 'SELECT count(*) n, coalesce(sum(collected_cents),0) c FROM dfx_findings WHERE collected_cents > 0')!;
  const byKind = all<{ kind: string; n: number; c: number }>(practice, `SELECT kind, count(*) n, coalesce(sum(amount_cents),0) c FROM dfx_findings f WHERE ${BUCKET_SQL.found} GROUP BY kind`);
  const reviews = all<{ review: string; n: number }>(practice, `SELECT review, count(*) n FROM dfx_findings f WHERE state='counted' GROUP BY review`);
  const needs = all<{ state: string; n: number }>(practice, "SELECT state, count(*) n FROM dfx_findings WHERE state IN ('fee_needed','data_needed','appealed') GROUP BY state");
  const lines = one<{ n: number }>(practice, 'SELECT count(*) n FROM dfx_claim_lines')!.n;
  const reviewed = reviews.filter((r) => r.review === 'right' || r.review === 'wrong').reduce((a, r) => a + r.n, 0);
  const right = reviews.find((r) => r.review === 'right')?.n ?? 0;
  return {
    found: { cents: found.c, findings: found.n }, confirmed: { cents: confirmed.c, findings: confirmed.n }, collected: { cents: collected.c, findings: collected.n },
    byKind: Object.fromEntries(byKind.map((k) => [k.kind, { cents: k.c, findings: k.n }])),
    reviews: Object.fromEntries(reviews.map((r) => [r.review, r.n])),
    needs: Object.fromEntries(needs.map((r) => [r.state, r.n])),
    // Share of reviewed findings marked right; null until something is reviewed. Not an accuracy claim.
    confirmedShare: reviewed ? right / reviewed : null, reviewedCount: reviewed, claimLines: lines,
  };
}

export function results(practice: Db, scope: Scope) {
  requirePerm(scope, 'view');
  const today = localNow().date;
  const dueSoon = one<{ n: number; c: number }>(practice, `SELECT count(*) n, coalesce(sum(amount_cents),0) c FROM dfx_findings f WHERE f.state='counted' AND f.review<>'wrong' AND f.collected_cents=0 AND f.deadline BETWEEN ? AND ?`,
    today, addDays(today, DEADLINES.dueSoonDays))!;
  return { ...totals(practice), dueSoon: { findings: dueSoon.n, cents: dueSoon.c, withinDays: DEADLINES.dueSoonDays } };
}

/** Requirements 1.4: denials with reason, date, amount and whether an appeal exists. */
export function denials(control: Db, practice: Db, scope: Scope, filter: 'unappealed' | 'all') {
  requirePerm(scope, 'view');
  const rows = all<Record<string, unknown>>(practice, `SELECT ${LIST_COLUMNS}, f.evaluation FROM dfx_findings f JOIN dfx_claim_lines l USING (line_key)
    WHERE f.kind='denial' ${filter === 'unappealed' ? "AND f.state<>'appealed'" : ''} ORDER BY f.amount_cents DESC, coalesce(f.deadline,'9999-12-31') LIMIT 500`).map((r) => {
    const e = JSON.parse(String(r.evaluation)) as Evaluation;
    const { evaluation: _, ...rest } = r;
    return { ...(camel(rest) as { findingId: string } & Record<string, unknown>), appealed: !!r.appeal_date, deadlineGivenBy: e.deadlineRule?.givenBy ?? null, feeNeeded: e.state === 'fee_needed' };
  });
  audit(control, { tenantId: scope.tenantId, clientId: scope.clientId, actorId: scope.userId, objectType: 'dfx_worklist', objectId: `denials:${filter}`, eventType: 'dfx_worklist_viewed',
    details: { bucket: `denials:${filter}`, shown: rows.length, findingIds: rows.map((r) => r.findingId) } });
  return { filter, items: rows };
}

function camel(r: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(r).map(([k, v]) => [k.replace(/_([a-z])/g, (_, c) => c.toUpperCase()), v]));
}
