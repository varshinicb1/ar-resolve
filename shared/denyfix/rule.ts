// The DenyFix rule at the centre (ADR 0130). Plain arithmetic in integer cents; no AI.
//
//   contract difference = contract fee - allowed fee
//   payment difference  = allowed fee - patient share - other insurance - agreed adjustments - paid
//
// Money counts as found only when the line's owed amount is above zero and every input is present.
// When both differences apply they are one finding, counted once: the insurer owes
//   max(contract fee, allowed) - patient share - other insurance - agreed adjustments - paid
// which equals contract difference + payment difference when the contract difference is positive,
// and the payment difference alone otherwise. An overpayment on one side never inflates the other.
//
// We never compare only what was paid: a line that is low only because the patient owes a
// deductible has allowed = contract fee and paid = allowed - patient share, so it owes $0.
import { createHash } from 'node:crypto';
import { addDays, formatCents } from './values.ts';

export const RULE = Object.freeze({
  id: 'DFX-PAY',
  // v2 (phase 2, ADR 0131): the appeal deadline is also worked out for counted short payments and
  // downcodes, from the same appeal window, so findings near their deadline can move to the top.
  version: 2,
  title: 'Contract fee and payment check for dental claim lines',
  deadlineFor: ['denial', 'short_payment', 'downcode'],
  minimumCents: 1,
  blankAsZero: ['other_insurance', 'agreed_adjustment'],
  required: ['allowed', 'paid', 'patient_share'],
});
export const RULE_SHA256 = createHash('sha256').update(JSON.stringify(RULE)).digest('hex');

export interface SourceRef { file: string; line: number; batchId: string }

export interface ClaimLine {
  claimNumber: string; lineNumber: string; insurer: string; plan: string;
  code: string; paidCode: string | null; tooth: string;
  treatmentDate: string; sentDate: string | null; decisionDate: string | null;
  billedCents: number; allowedCents: number | null; paidCents: number | null; patientShareCents: number | null;
  otherInsuranceCents: number | null; agreedAdjustmentCents: number | null;
  adjustmentCodes: string; denialCode: string; appealDate: string | null;
  source: SourceRef;
}

export interface Fee { insurer: string; plan: string; code: string; feeCents: number; start: string; end: string | null; source: SourceRef }
export interface AppealRule { insurer: string; plan: string; days: number; givenBy: string; source: SourceRef }

export type Kind = 'short_payment' | 'downcode' | 'denial';
/** counted: adds to found. fee_needed / data_needed: listed, adds $0. appealed: denial already appealed, adds $0. */
export type State = 'counted' | 'fee_needed' | 'data_needed' | 'appealed' | 'no_difference';

export interface ProofLine { label: string; value: string; source?: SourceRef }

export interface Evaluation {
  kind: Kind; state: State; amountCents: number;
  contractDiffCents: number | null; paymentDiffCents: number | null;
  basis: 'contract' | 'payment' | 'both' | 'denial' | null;
  fee: Fee | null; deadline: string | null; deadlineRule: AppealRule | null;
  proof: ProofLine[]; missing: string[];
  ruleId: string; ruleVersion: number; ruleSha256: string;
}

const key = (s: string) => s.trim().toLowerCase();

/** The contract fee in force on the treatment date. Overlaps are refused when fees are loaded. */
export function feeInForce(fees: readonly Fee[], insurer: string, plan: string, code: string, date: string): Fee | null {
  return fees.find((f) => key(f.insurer) === key(insurer) && key(f.plan) === key(plan) && f.code === code && f.start <= date && (f.end === null || date <= f.end)) ?? null;
}

/** The appeal window RevGen or the insurer gave us: an exact plan beats a rule for every plan ("*"). */
export function appealRuleFor(rules: readonly AppealRule[], insurer: string, plan: string): AppealRule | null {
  const mine = rules.filter((r) => key(r.insurer) === key(insurer));
  return mine.find((r) => key(r.plan) === key(plan)) ?? mine.find((r) => r.plan.trim() === '*') ?? null;
}

const src = (s: SourceRef) => `${s.file} line ${s.line}`;

export function evaluate(line: ClaimLine, fees: readonly Fee[], appealRules: readonly AppealRule[]): Evaluation {
  const base = { ruleId: RULE.id, ruleVersion: RULE.version, ruleSha256: RULE_SHA256 };
  const fee = feeInForce(fees, line.insurer, line.plan, line.code, line.treatmentDate);
  const proof: ProofLine[] = [
    { label: 'Claim line', value: `${line.claimNumber} line ${line.lineNumber}, ${line.code}${line.tooth ? ` tooth/area ${line.tooth}` : ''}, treated ${line.treatmentDate}`, source: line.source },
    { label: 'Insurer and plan', value: `${line.insurer}, ${line.plan}` },
  ];
  proof.push(fee
    ? { label: 'Contract fee in force', value: `${formatCents(fee.feeCents)} for ${fee.code}, ${fee.start} to ${fee.end ?? 'open'}`, source: fee.source }
    : { label: 'Contract fee in force', value: `None on file for ${line.code} on ${line.treatmentDate}: fee needed` });

  if (line.denialCode.trim()) {
    const rule = appealRuleFor(appealRules, line.insurer, line.plan);
    const deadline = rule && line.decisionDate ? addDays(line.decisionDate, rule.days) : null;
    proof.push({ label: 'Denial', value: `Reason ${line.denialCode.trim()}${line.decisionDate ? `, decided ${line.decisionDate}` : ''}` });
    proof.push({ label: 'Appeal', value: line.appealDate ? `Appealed ${line.appealDate}` : 'No appeal on file' });
    proof.push(rule
      ? { label: 'Appeal deadline', value: deadline ? `${deadline} (${rule.days} days, given by ${rule.givenBy})` : `${rule.days} days from decision, but the decision date is missing`, source: rule.source }
      : { label: 'Appeal deadline', value: 'Not shown: no appeal rule from RevGen or the insurer for this plan' });
    const amount = fee ? fee.feeCents : 0;
    const state: State = line.appealDate ? 'appealed' : fee ? 'counted' : 'fee_needed';
    if (fee) proof.push({ label: 'Amount at stake', value: `${formatCents(fee.feeCents)}, the contract fee${state === 'appealed' ? ' (not counted: already appealed)' : ''}` });
    return { ...base, kind: 'denial', state, amountCents: state === 'counted' ? amount : 0, contractDiffCents: null, paymentDiffCents: null, basis: 'denial', fee, deadline, deadlineRule: rule, proof, missing: fee ? [] : ['contract fee'] };
  }

  const kind: Kind = line.paidCode && line.paidCode !== line.code ? 'downcode' : 'short_payment';
  if (kind === 'downcode') proof.push({ label: 'Code changed by insurer', value: `Billed ${line.code}, paid as ${line.paidCode}. Check the plan's alternate-benefit terms.` });
  const missing: string[] = [];
  if (line.allowedCents === null) missing.push('allowed amount');
  if (line.paidCents === null) missing.push('paid amount');
  if (line.patientShareCents === null) missing.push('patient share');
  if (!fee) missing.unshift('contract fee');
  if (missing.length) {
    proof.push({ label: 'Not counted', value: `Missing ${missing.join(', ')}. Adds $0 until supplied.` });
    return { ...base, kind, state: fee ? 'data_needed' : 'fee_needed', amountCents: 0, contractDiffCents: null, paymentDiffCents: null, basis: null, fee, deadline: null, deadlineRule: null, proof, missing };
  }
  const allowed = line.allowedCents!, paid = line.paidCents!, pt = line.patientShareCents!;
  const other = line.otherInsuranceCents ?? 0, adj = line.agreedAdjustmentCents ?? 0;
  const contractDiff = fee!.feeCents - allowed;
  const paymentDiff = allowed - pt - other - adj - paid;
  const owed = Math.max(fee!.feeCents, allowed) - pt - other - adj - paid;
  proof.push({ label: 'Allowed by insurer', value: formatCents(allowed), source: line.source });
  proof.push({ label: 'Patient share', value: formatCents(pt) });
  proof.push({ label: 'Other insurance', value: line.otherInsuranceCents === null ? '$0.00 (blank, read as $0)' : formatCents(other) });
  proof.push({ label: 'Agreed adjustments', value: `${line.agreedAdjustmentCents === null ? '$0.00 (blank, read as $0)' : formatCents(adj)}${line.adjustmentCodes ? `; codes ${line.adjustmentCodes}` : ''}` });
  proof.push({ label: 'Paid by insurer', value: formatCents(paid), source: line.source });
  proof.push({ label: 'Contract difference', value: `${formatCents(fee!.feeCents)} - ${formatCents(allowed)} = ${formatCents(contractDiff)}` });
  proof.push({ label: 'Payment difference', value: `${formatCents(allowed)} - ${formatCents(pt)} - ${formatCents(other)} - ${formatCents(adj)} - ${formatCents(paid)} = ${formatCents(paymentDiff)}` });
  const amount = owed >= RULE.minimumCents ? owed : 0;
  const basis = amount === 0 ? null : contractDiff > 0 && paymentDiff > 0 ? 'both' : contractDiff > 0 ? 'contract' : 'payment';
  proof.push({ label: 'Owed, counted once', value: amount ? `${formatCents(amount)}${basis === 'both' ? ' (both differences, one finding)' : ''}` : 'Nothing owed' });
  let deadline: string | null = null, deadlineRule: AppealRule | null = null;
  if (amount) {
    deadlineRule = appealRuleFor(appealRules, line.insurer, line.plan);
    deadline = deadlineRule && line.decisionDate ? addDays(line.decisionDate, deadlineRule.days) : null;
    proof.push(deadlineRule
      ? { label: 'Appeal deadline', value: deadline ? `${deadline} (${deadlineRule.days} days from the payment decision, given by ${deadlineRule.givenBy})` : `${deadlineRule.days} days from decision, but the decision date is missing`, source: deadlineRule.source }
      : { label: 'Appeal deadline', value: 'Not shown: no appeal rule from RevGen or the insurer for this plan' });
  }
  return { ...base, kind, state: amount ? 'counted' : 'no_difference', amountCents: amount, contractDiffCents: contractDiff, paymentDiffCents: paymentDiff, basis, fee, deadline, deadlineRule, proof, missing: [] };
}

export { src as sourceText };
