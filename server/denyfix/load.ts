// DenyFix loaders (ADR 0130, requirements 1.1 and 1.2): claim lines with payments, contract fees,
// and appeal rules, each from CSV. Every bad row is listed with its reasons and never dropped in
// silence. Loading the same file twice changes nothing. A file carrying patient names, birth dates,
// social security numbers, or card or bank details is refused whole and nothing from it is kept.
import { type Db, all, one, run } from '../db/db.ts';
import { AppError, invalid, newId, nowIso, sha256 } from '../util.ts';
import { requirePerm, type Scope } from '../services/auth.ts';
import { audit } from '../services/audit.ts';
import { CsvError, parseCsv, type CsvRecord } from '../../shared/denyfix/csv.ts';
import { screenHeader, screenRecords, type PrivacyHit } from '../../shared/denyfix/privacy.ts';
import { CDT_CODE, parseCents, parseDate } from '../../shared/denyfix/values.ts';
import { ptx } from './store.ts';
import { recompute } from './findings.ts';

export type FileKind = 'claims' | 'fees' | 'appeal_rules';

interface FieldSpec { name: string; required: boolean; type: 'text' | 'money' | 'date' | 'code' | 'int'; aliases?: string[] }

export const SPECS: Record<FileKind, FieldSpec[]> = {
  claims: [
    { name: 'claim_number', required: true, type: 'text', aliases: ['claim_id', 'claim_no', 'claim'] },
    { name: 'line_number', required: true, type: 'text', aliases: ['line', 'line_no', 'service_line'] },
    { name: 'practice_id', required: false, type: 'text', aliases: ['practice'] },
    { name: 'insurer', required: true, type: 'text', aliases: ['payer', 'carrier', 'insurance_company'] },
    { name: 'plan', required: true, type: 'text', aliases: ['plan_name', 'network', 'fee_schedule'] },
    { name: 'procedure_code', required: true, type: 'code', aliases: ['cdt_code', 'code', 'treatment_code', 'procedure'] },
    { name: 'tooth', required: false, type: 'text', aliases: ['tooth_or_area', 'area', 'tooth_number', 'surface'] },
    { name: 'treatment_date', required: true, type: 'date', aliases: ['date_of_service', 'service_date', 'dos'] },
    { name: 'sent_date', required: false, type: 'date', aliases: ['submitted_date', 'claim_sent_date'] },
    { name: 'billed', required: true, type: 'money', aliases: ['billed_amount', 'charge', 'submitted_amount'] },
    { name: 'decision_date', required: false, type: 'date', aliases: ['adjudication_date', 'processed_date', 'eob_date'] },
    { name: 'paid_code', required: false, type: 'code', aliases: ['adjudicated_code', 'allowed_code', 'processed_code'] },
    { name: 'allowed', required: false, type: 'money', aliases: ['allowed_amount'] },
    { name: 'paid', required: false, type: 'money', aliases: ['paid_amount', 'insurance_paid', 'payer_paid'] },
    { name: 'patient_share', required: false, type: 'money', aliases: ['patient_portion', 'patient_responsibility', 'patient_resp'] },
    { name: 'other_insurance', required: false, type: 'money', aliases: ['other_insurance_paid', 'cob', 'secondary_paid'] },
    { name: 'agreed_adjustment', required: false, type: 'money', aliases: ['agreed_adjustments', 'adjustment', 'adjustment_amount'] },
    { name: 'adjustment_codes', required: false, type: 'text', aliases: ['carc', 'adjustment_reason_codes', 'reason_codes'] },
    { name: 'denial_code', required: false, type: 'text', aliases: ['denial_reason', 'denial_reason_code'] },
    { name: 'appeal_date', required: false, type: 'date', aliases: ['appealed_on', 'appeal_sent_date'] },
  ],
  fees: [
    { name: 'insurer', required: true, type: 'text', aliases: ['payer', 'carrier'] },
    { name: 'plan', required: true, type: 'text', aliases: ['plan_name', 'network', 'fee_schedule'] },
    { name: 'procedure_code', required: true, type: 'code', aliases: ['cdt_code', 'code'] },
    { name: 'fee', required: true, type: 'money', aliases: ['contract_fee', 'contracted_fee', 'amount'] },
    { name: 'start_date', required: true, type: 'date', aliases: ['effective_date', 'start', 'from'] },
    { name: 'end_date', required: true, type: 'date', aliases: ['end', 'to', 'termination_date'] },
  ],
  appeal_rules: [
    { name: 'insurer', required: true, type: 'text', aliases: ['payer', 'carrier'] },
    { name: 'plan', required: true, type: 'text', aliases: ['plan_name'] },
    { name: 'days', required: true, type: 'int', aliases: ['appeal_days', 'days_to_appeal'] },
    { name: 'given_by', required: true, type: 'text', aliases: ['source', 'stated_by'] },
  ],
};

export interface RowProblem { line: number; reasons: string[] }
export interface LoadReport {
  kind: FileKind; sourceName: string; sourceSha256: string; committed: boolean; batchId: string | null; duplicateOf: string | null;
  rows: number; accepted: number; rejected: number; unchanged: number; updated: number; created: number;
  ignoredColumns: string[]; mapping: { field: string; column: string | null }[];
  problems: RowProblem[];
  controlTotals: Record<string, { file: number; accepted: number; rejectedRows: number }>;
}

export class PrivacyRejection extends AppError {
  constructor(hits: PrivacyHit[]) {
    super(422, 'privacy_rejected', `This file was refused and nothing from it was kept: it contains ${[...new Set(hits.map((h) => h.category))].join(', ')}. DenyFix does not need these. Remove the columns and load it again.`,
      { hits });
  }
}

function mapColumns(kind: FileKind, header: string[]) {
  const mapping = SPECS[kind].map((f) => ({ field: f.name, column: [f.name, ...(f.aliases ?? [])].find((c) => header.includes(c)) ?? null }));
  const used = new Set(mapping.map((m) => m.column).filter(Boolean));
  return { mapping, ignored: header.filter((h) => !used.has(h)) };
}

type Parsed = Record<string, string | number | null>;

function parseRow(kind: FileKind, header: string[], mapping: { field: string; column: string | null }[], rec: CsvRecord): { values: Parsed; reasons: string[] } {
  const values: Parsed = {};
  const reasons: string[] = [];
  if (rec.cells.length !== header.length) reasons.push(`Has ${rec.cells.length} values but the header has ${header.length} columns`);
  for (const spec of SPECS[kind]) {
    const col = mapping.find((m) => m.field === spec.name)!.column;
    const raw = col ? (rec.cells[header.indexOf(col)] ?? '').trim() : '';
    if (!raw) {
      if (spec.required) reasons.push(`${spec.name} is empty`);
      values[spec.name] = spec.type === 'text' ? '' : null;
      continue;
    }
    if (spec.type === 'money') {
      const c = parseCents(raw);
      if (c === null) reasons.push(`${spec.name} "${raw.slice(0, 20)}" is not a dollar amount`);
      else if (c < 0) reasons.push(`${spec.name} is negative`);
      values[spec.name] = c;
    } else if (spec.type === 'date') {
      const d = parseDate(raw);
      if (!d) reasons.push(`${spec.name} "${raw.slice(0, 20)}" is not a real date (use YYYY-MM-DD)`);
      values[spec.name] = d;
    } else if (spec.type === 'code') {
      const code = raw.toUpperCase();
      if (!CDT_CODE.test(code)) reasons.push(`${spec.name} "${raw.slice(0, 12)}" is not a dental (CDT) code like D2740`);
      values[spec.name] = code;
    } else if (spec.type === 'int') {
      if (!/^\d{1,4}$/.test(raw) || Number(raw) < 1) reasons.push(`${spec.name} "${raw.slice(0, 12)}" must be a whole number of days`);
      values[spec.name] = Number(raw);
    } else values[spec.name] = raw.slice(0, 200);
  }
  return { values, reasons };
}

const MONEY_FIELDS: Record<FileKind, string[]> = { claims: ['billed', 'allowed', 'paid', 'patient_share', 'other_insurance', 'agreed_adjustment'], fees: ['fee'], appeal_rules: [] };

export function loadFile(control: Db, practice: Db, scope: Scope, input: { kind: FileKind; sourceName: string; csv: string; commit: boolean }): LoadReport {
  requirePerm(scope, 'import');
  if (!SPECS[input.kind]) throw invalid('kind must be claims, fees or appeal_rules');
  const sourceName = String(input.sourceName || `${input.kind}.csv`).slice(0, 120);
  const csv = String(input.csv ?? '');
  if (!csv.trim()) throw invalid('The file is empty');
  let table;
  try { table = parseCsv(csv); } catch (e) {
    if (e instanceof CsvError) throw invalid(`The file could not be read at line ${e.line}: ${e.message}`);
    throw e;
  }
  const { header, records } = table;
  const sourceSha256 = sha256(csv);

  // Privacy first: a refused file leaves no rows behind, only an audit event without values.
  const dateOrMoney = new Set(SPECS[input.kind].filter((s) => s.type === 'money' || s.type === 'date').flatMap((s) => [s.name, ...(s.aliases ?? [])]));
  const hits = [...screenHeader(header), ...screenRecords(header, records, dateOrMoney)];
  if (hits.length) {
    if (input.commit) audit(control, { tenantId: scope.tenantId, clientId: scope.clientId, actorId: scope.userId, objectType: 'dfx_file', objectId: sourceSha256.slice(0, 16),
      eventType: 'dfx_file_privacy_rejected', details: { kind: input.kind, categories: [...new Set(hits.map((h) => h.category))], columns: [...new Set(hits.map((h) => h.column))] } });
    throw new PrivacyRejection(hits);
  }

  const { mapping, ignored } = mapColumns(input.kind, header);
  const missingRequired = SPECS[input.kind].filter((s) => s.required && !mapping.find((m) => m.field === s.name)!.column).map((s) => s.name);
  if (missingRequired.length) throw invalid(`The file is missing required columns: ${missingRequired.join(', ')}`, { mapping, header });

  const report: LoadReport = {
    kind: input.kind, sourceName, sourceSha256, committed: false, batchId: null, duplicateOf: null,
    rows: records.length, accepted: 0, rejected: 0, unchanged: 0, updated: 0, created: 0, ignoredColumns: ignored, mapping, problems: [],
    controlTotals: Object.fromEntries(MONEY_FIELDS[input.kind].map((f) => [f, { file: 0, accepted: 0, rejectedRows: 0 }])),
  };
  const prior = one<{ batch_id: string }>(practice, 'SELECT batch_id FROM dfx_batches WHERE kind=? AND source_sha256=?', input.kind, sourceSha256);

  const parsed: { line: number; v: Parsed }[] = [];
  const seen = new Map<string, number>();
  for (const rec of records) {
    const { values, reasons } = parseRow(input.kind, header, mapping, rec);
    for (const f of MONEY_FIELDS[input.kind]) if (typeof values[f] === 'number') report.controlTotals[f].file += values[f] as number;
    const k = naturalKey(input.kind, values);
    if (k && seen.has(k)) reasons.push(`Same ${input.kind === 'claims' ? 'claim line' : 'entry'} as line ${seen.get(k)}`);
    if (input.kind === 'claims' && values.practice_id && values.practice_id !== scope.clientId) reasons.push(`practice_id "${String(values.practice_id).slice(0, 30)}" is not the practice you are loading for`);
    if (input.kind === 'fees' && values.start_date && values.end_date && (values.end_date as string) < (values.start_date as string)) reasons.push('end_date is before start_date');
    if (reasons.length) {
      report.problems.push({ line: rec.line, reasons });
      for (const f of MONEY_FIELDS[input.kind]) if (typeof values[f] === 'number') report.controlTotals[f].rejectedRows += values[f] as number;
      continue;
    }
    if (k) seen.set(k, rec.line);
    parsed.push({ line: rec.line, v: values });
  }
  if (input.kind === 'fees') checkFeeOverlaps(practice, parsed, report);
  const good = parsed.filter((p) => !report.problems.some((x) => x.line === p.line));
  for (const p of good) for (const f of MONEY_FIELDS[input.kind]) if (typeof p.v[f] === 'number') report.controlTotals[f].accepted += p.v[f] as number;
  report.accepted = good.length;
  report.rejected = report.problems.length;
  report.problems.sort((a, b) => a.line - b.line);

  if (prior) {
    report.duplicateOf = prior.batch_id;
    report.unchanged = report.accepted;
    return report; // the same file again: nothing to do, nothing duplicated
  }
  if (!input.commit) {
    for (const p of good) {
      const state = rowState(practice, input.kind, p.v);
      if (state === 'unchanged') report.unchanged++; else if (state === 'updated') report.updated++; else report.created++;
    }
    return report;
  }

  const batchId = newId('dfb');
  ptx(practice, () => {
    run(practice, 'INSERT INTO dfx_batches VALUES (?,?,?,?,?,?,?,?,?,?,?,?)', batchId, input.kind, sourceName, sourceSha256, report.rows, report.accepted, report.rejected, 0, 0,
      JSON.stringify(report.controlTotals), scope.userId, nowIso());
    for (const pr of report.problems) run(practice, 'INSERT INTO dfx_rejections VALUES (?,?,?)', batchId, pr.line, JSON.stringify(pr.reasons));
    const touched: string[] = [];
    for (const p of good) {
      const state = write(practice, input.kind, p.v, batchId, sourceName, p.line);
      if (state === 'unchanged') report.unchanged++; else { if (state === 'updated') report.updated++; else report.created++; if (input.kind === 'claims') touched.push(naturalKey('claims', p.v)!); }
    }
    run(practice, 'UPDATE dfx_batches SET unchanged=?, updated=? WHERE batch_id=?', report.unchanged, report.updated, batchId);
    // Claims: only the lines that changed. Fees and appeal rules can change any line's result.
    if (input.kind === 'claims') recompute(practice, scope.userId, touched); else if (report.created || report.updated) recompute(practice, scope.userId, null);
  });
  report.committed = true;
  report.batchId = batchId;
  audit(control, { tenantId: scope.tenantId, clientId: scope.clientId, actorId: scope.userId, objectType: 'dfx_batch', objectId: batchId, eventType: 'dfx_file_loaded',
    details: { kind: input.kind, sourceSha256, rows: report.rows, accepted: report.accepted, rejected: report.rejected, created: report.created, updated: report.updated, unchanged: report.unchanged } });
  return report;
}

function naturalKey(kind: FileKind, v: Parsed): string | null {
  if (kind === 'claims') return v.claim_number && v.line_number ? `${v.claim_number}#${v.line_number}` : null;
  if (kind === 'fees') return v.insurer && v.plan && v.procedure_code && v.start_date ? [v.insurer, v.plan, v.procedure_code, v.start_date].map((x) => String(x).trim().toLowerCase()).join('|') : null;
  return v.insurer && v.plan ? [v.insurer, v.plan].map((x) => String(x).trim().toLowerCase()).join('|') : null;
}

// Two fees for the same insurer, plan and code may not be in force on the same day: the claim
// would have two answers. The newer row is refused with the line it collides with.
function checkFeeOverlaps(practice: Db, parsed: { line: number; v: Parsed }[], report: LoadReport) {
  const stored = all<{ fee_key: string; insurer: string; plan: string; code: string; start_date: string; end_date: string | null; source_name: string; source_line: number }>(practice,
    'SELECT fee_key, insurer, plan, code, start_date, end_date, source_name, source_line FROM dfx_fees');
  const groups = new Map<string, { key: string; start: string; end: string; where: string; line?: number }[]>();
  const g = (insurer: string, plan: string, code: string) => `${insurer.trim().toLowerCase()}|${plan.trim().toLowerCase()}|${code}`;
  for (const s of stored) {
    const k = g(s.insurer, s.plan, s.code);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push({ key: s.fee_key, start: s.start_date, end: s.end_date ?? '9999-12-31', where: `${s.source_name} line ${s.source_line}` });
  }
  for (const p of parsed) {
    const k = g(String(p.v.insurer), String(p.v.plan), String(p.v.procedure_code));
    const mine = { key: naturalKey('fees', p.v)!, start: String(p.v.start_date), end: String(p.v.end_date), where: `line ${p.line}`, line: p.line };
    const list = groups.get(k) ?? [];
    const clash = list.find((o) => o.key !== mine.key && o.start <= mine.end && mine.start <= o.end);
    if (clash) { report.problems.push({ line: p.line, reasons: [`Overlaps the fee at ${clash.where} (${clash.start} to ${clash.end === '9999-12-31' ? 'open' : clash.end})`] }); continue; }
    const same = list.findIndex((o) => o.key === mine.key);
    if (same >= 0) list[same] = mine; else list.push(mine);
    groups.set(k, list);
  }
}

function claimContent(v: Parsed) {
  return sha256(JSON.stringify(SPECS.claims.map((s) => v[s.name] ?? null)));
}

function rowState(practice: Db, kind: FileKind, v: Parsed): 'created' | 'updated' | 'unchanged' {
  if (kind === 'claims') {
    const r = one<{ content_sha256: string }>(practice, 'SELECT content_sha256 FROM dfx_claim_lines WHERE line_key=?', naturalKey('claims', v));
    return !r ? 'created' : r.content_sha256 === claimContent(v) ? 'unchanged' : 'updated';
  }
  if (kind === 'fees') {
    const r = one<{ fee_cents: number; end_date: string | null }>(practice, 'SELECT fee_cents, end_date FROM dfx_fees WHERE fee_key=?', naturalKey('fees', v));
    return !r ? 'created' : r.fee_cents === v.fee && r.end_date === v.end_date ? 'unchanged' : 'updated';
  }
  const r = one<{ days: number; given_by: string }>(practice, 'SELECT days, given_by FROM dfx_appeal_rules WHERE rule_key=?', naturalKey('appeal_rules', v));
  return !r ? 'created' : r.days === v.days && r.given_by === v.given_by ? 'unchanged' : 'updated';
}

function write(practice: Db, kind: FileKind, v: Parsed, batchId: string, sourceName: string, line: number): 'created' | 'updated' | 'unchanged' {
  const state = rowState(practice, kind, v);
  if (state === 'unchanged') return state;
  const key = naturalKey(kind, v)!;
  if (kind === 'claims') {
    run(practice, `INSERT INTO dfx_claim_lines VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(line_key) DO UPDATE SET claim_number=excluded.claim_number, line_number=excluded.line_number, insurer=excluded.insurer, plan=excluded.plan, code=excluded.code,
      paid_code=excluded.paid_code, tooth=excluded.tooth, treatment_date=excluded.treatment_date, sent_date=excluded.sent_date, decision_date=excluded.decision_date,
      billed_cents=excluded.billed_cents, allowed_cents=excluded.allowed_cents, paid_cents=excluded.paid_cents, patient_share_cents=excluded.patient_share_cents,
      other_insurance_cents=excluded.other_insurance_cents, agreed_adjustment_cents=excluded.agreed_adjustment_cents, adjustment_codes=excluded.adjustment_codes,
      denial_code=excluded.denial_code, appeal_date=excluded.appeal_date, content_sha256=excluded.content_sha256, batch_id=excluded.batch_id,
      source_name=excluded.source_name, source_line=excluded.source_line, updated_at=excluded.updated_at`,
      key, v.claim_number, v.line_number, v.insurer, v.plan, v.procedure_code, v.paid_code, v.tooth, v.treatment_date, v.sent_date, v.decision_date,
      v.billed, v.allowed, v.paid, v.patient_share, v.other_insurance, v.agreed_adjustment, v.adjustment_codes, v.denial_code, v.appeal_date,
      claimContent(v), batchId, sourceName, line, nowIso());
  } else if (kind === 'fees') {
    run(practice, `INSERT INTO dfx_fees VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(fee_key) DO UPDATE SET fee_cents=excluded.fee_cents, end_date=excluded.end_date,
      batch_id=excluded.batch_id, source_name=excluded.source_name, source_line=excluded.source_line`,
      key, v.insurer, v.plan, v.procedure_code, v.fee, v.start_date, v.end_date, batchId, sourceName, line);
  } else {
    run(practice, `INSERT INTO dfx_appeal_rules VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(rule_key) DO UPDATE SET days=excluded.days, given_by=excluded.given_by,
      batch_id=excluded.batch_id, source_name=excluded.source_name, source_line=excluded.source_line`,
      key, v.insurer, v.plan, v.days, v.given_by, batchId, sourceName, line);
  }
  return state;
}

export function listBatches(practice: Db, scope: Scope) {
  requirePerm(scope, 'view');
  return all<Record<string, unknown>>(practice, 'SELECT batch_id, kind, source_name, source_sha256, rows_total, accepted, rejected, unchanged, updated, control_totals, created_by, created_at FROM dfx_batches ORDER BY created_at DESC LIMIT 100')
    .map((b) => ({ ...b, control_totals: JSON.parse(String(b.control_totals)) }));
}

export function batchRejections(practice: Db, scope: Scope, batchId: string) {
  requirePerm(scope, 'view');
  return all<{ line: number; reasons: string }>(practice, 'SELECT line, reasons FROM dfx_rejections WHERE batch_id=? ORDER BY line', batchId).map((r) => ({ line: r.line, reasons: JSON.parse(r.reasons) }));
}
