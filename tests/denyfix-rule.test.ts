// DenyFix rule and parsing, without the server (ADR 0130).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, feeInForce, type ClaimLine, type Fee, type AppealRule } from '../shared/denyfix/rule.ts';
import { parseCents, parseDate } from '../shared/denyfix/values.ts';
import { parseCsv } from '../shared/denyfix/csv.ts';
import { luhn, screenHeader, screenValue } from '../shared/denyfix/privacy.ts';

const src = { file: 'claims.csv', line: 2, batchId: 'b1' };
const fees: Fee[] = [
  { insurer: 'Northwind Dental', plan: 'PPO Gold', code: 'D2740', feeCents: 100000, start: '2025-01-01', end: '2025-12-31', source: { file: 'fees.csv', line: 2, batchId: 'f1' } },
  { insurer: 'Northwind Dental', plan: 'PPO Gold', code: 'D2740', feeCents: 106000, start: '2026-01-01', end: '2026-12-31', source: { file: 'fees.csv', line: 3, batchId: 'f1' } },
];
const rules: AppealRule[] = [{ insurer: 'Northwind Dental', plan: '*', days: 180, givenBy: 'RevGen', source: { file: 'rules.csv', line: 2, batchId: 'r1' } }];
const line = (o: Partial<ClaimLine>): ClaimLine => ({
  claimNumber: 'SYN-1', lineNumber: '1', insurer: 'Northwind Dental', plan: 'PPO Gold', code: 'D2740', paidCode: null, tooth: '3', treatmentDate: '2026-03-02',
  sentDate: '2026-03-02', decisionDate: '2026-04-01', billedCents: 140000, allowedCents: 106000, paidCents: 84800, patientShareCents: 21200,
  otherInsuranceCents: null, agreedAdjustmentCents: null, adjustmentCodes: 'CO-45', denialCode: '', appealDate: null, source: src, ...o,
});

test('money and dates parse exactly; impossible values are refused', () => {
  assert.equal(parseCents('$1,234.56'), 123456);
  assert.equal(parseCents('0.1'), 10);
  assert.equal(parseCents('19.99'), 1999); // no floating-point drift
  assert.equal(parseCents('12.345'), null);
  assert.equal(parseCents('1,23.00'), null);
  assert.equal(parseCents('abc'), null);
  assert.equal(parseDate('2026-02-30'), null);
  assert.equal(parseDate('03/02/2026'), '2026-03-02');
  assert.equal(parseDate('2024-02-29'), '2024-02-29');
});

test('CSV reader keeps quoted commas, quotes and line breaks, and the starting line of each record', () => {
  const t = parseCsv('A,B\r\n"x, y","say ""hi"""\n"multi\nline",2\n');
  assert.deepEqual(t.header, ['a', 'b']);
  assert.deepEqual(t.records[0], { line: 2, cells: ['x, y', 'say "hi"'] });
  assert.deepEqual(t.records[1], { line: 3, cells: ['multi\nline', '2'] });
});

test('the fee in force on the treatment date is used, not today\'s fee', () => {
  assert.equal(feeInForce(fees, 'northwind dental', 'ppo gold', 'D2740', '2025-06-01')!.feeCents, 100000);
  assert.equal(feeInForce(fees, 'Northwind Dental', 'PPO Gold', 'D2740', '2026-06-01')!.feeCents, 106000);
  assert.equal(feeInForce(fees, 'Northwind Dental', 'PPO Gold', 'D2740', '2027-01-01'), null);
  // Paid correctly at the 2025 fee: no finding, although the 2026 fee is higher.
  const e = evaluate(line({ treatmentDate: '2025-06-01', allowedCents: 100000, patientShareCents: 20000, paidCents: 80000 }), fees, rules);
  assert.equal(e.state, 'no_difference');
});

test('a line lower only because of a deductible is not flagged', () => {
  const e = evaluate(line({ patientShareCents: 5000 + 20200, paidCents: 106000 - 25200, adjustmentCodes: 'CO-45,PR-1' }), fees, rules);
  assert.equal(e.state, 'no_difference');
  assert.equal(e.amountCents, 0);
});

test('contract difference uses the allowed fee, never only what was paid', () => {
  const e = evaluate(line({ allowedCents: 100000, patientShareCents: 20000, paidCents: 80000 }), fees, rules);
  assert.equal(e.contractDiffCents, 6000);
  assert.equal(e.paymentDiffCents, 0);
  assert.equal(e.amountCents, 6000);
  assert.equal(e.basis, 'contract');
});

test('payment difference subtracts patient share, other insurance and agreed adjustments', () => {
  const e = evaluate(line({ otherInsuranceCents: 10000, agreedAdjustmentCents: 1000, paidCents: 106000 - 21200 - 10000 - 1000 - 2500 }), fees, rules);
  assert.equal(e.paymentDiffCents, 2500);
  assert.equal(e.amountCents, 2500);
  assert.equal(e.basis, 'payment');
});

test('when both differences apply the money is counted once', () => {
  const e = evaluate(line({ allowedCents: 100000, patientShareCents: 20000, paidCents: 75000 }), fees, rules);
  assert.equal(e.contractDiffCents, 6000);
  assert.equal(e.paymentDiffCents, 5000);
  assert.equal(e.amountCents, 11000); // one finding: 106000 - 20000 - 75000
  assert.equal(e.basis, 'both');
});

test('an overpayment on one side never inflates the other', () => {
  const e = evaluate(line({ allowedCents: 100000, patientShareCents: 20000, paidCents: 83000 }), fees, rules);
  assert.equal(e.contractDiffCents, 6000);
  assert.equal(e.paymentDiffCents, -3000);
  assert.equal(e.amountCents, 3000);
});

test('a missing fee is "fee needed" and adds $0; missing inputs add $0', () => {
  const f = evaluate(line({ code: 'D2950' }), fees, rules);
  assert.equal(f.state, 'fee_needed');
  assert.equal(f.amountCents, 0);
  const d = evaluate(line({ patientShareCents: null, paidCents: 1 }), fees, rules);
  assert.equal(d.state, 'data_needed');
  assert.equal(d.amountCents, 0);
  assert.deepEqual(d.missing, ['patient share']);
});

test('a code the insurer changed to a cheaper one is its own type', () => {
  const e = evaluate(line({ paidCode: 'D2750', allowedCents: 97500, patientShareCents: 19500, paidCents: 78000 }), fees, rules);
  assert.equal(e.kind, 'downcode');
  assert.equal(e.amountCents, 8500);
});

test('denials: deadline only when an appeal rule was given; an appealed denial adds $0', () => {
  const d = evaluate(line({ denialCode: 'CO-29', allowedCents: 0, paidCents: 0, patientShareCents: 0 }), fees, rules);
  assert.equal(d.kind, 'denial');
  assert.equal(d.amountCents, 106000);
  assert.equal(d.deadline, '2026-09-28');
  const noRule = evaluate(line({ insurer: 'Summit Mutual', denialCode: 'CO-29' }), [{ ...fees[1], insurer: 'Summit Mutual' }], rules);
  assert.equal(noRule.deadline, null);
  assert.match(noRule.proof.find((p) => p.label === 'Appeal deadline')!.value, /Not shown/);
  const appealed = evaluate(line({ denialCode: 'CO-29', appealDate: '2026-04-10' }), fees, rules);
  assert.equal(appealed.state, 'appealed');
  assert.equal(appealed.amountCents, 0);
});

test('every finding carries its proof: contract fee, allowed fee and source lines', () => {
  const e = evaluate(line({ allowedCents: 100000, patientShareCents: 20000, paidCents: 80000 }), fees, rules);
  const fee = e.proof.find((p) => p.label === 'Contract fee in force')!;
  assert.equal(fee.source!.file, 'fees.csv');
  assert.equal(fee.source!.line, 3);
  assert.equal(e.proof.find((p) => p.label === 'Allowed by insurer')!.value, '$1,000.00');
  assert.equal(e.proof.find((p) => p.label === 'Claim line')!.source!.line, 2);
  assert.equal(e.ruleId, 'DFX-PAY');
  assert.equal(e.ruleVersion, 2);
});

test('privacy screen: names, birth dates, SSNs, card and bank details', () => {
  assert.deepEqual(screenHeader(['claim_number', 'patient_name', 'dob', 'routing_number', 'card_number', 'insurer']).map((h) => h.category),
    ['patient name', 'birth date', 'bank details', 'card details']);
  assert.equal(screenHeader(['claim_number', 'plan', 'procedure_code', 'treatment_date', 'paid']).length, 0);
  assert.equal(screenValue('4111 1111 1111 1111'), 'card number');
  assert.equal(screenValue('note 123-45-6789'), 'social security number');
  assert.equal(screenValue('SYN-07-000123'), null);
  assert.ok(luhn('4111111111111111'));
  assert.ok(!luhn('4111111111111112'));
});
