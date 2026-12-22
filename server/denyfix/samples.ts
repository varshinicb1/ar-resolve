// Invented DenyFix data (ADR 0130). Every practice, insurer, claim and amount here is made up.
// The generator plants known answers without using the rule engine, so tests can check the
// engine against them (requirements 1.3: "a set of 200 claims with known answers").
import { formatCents } from '../../shared/denyfix/values.ts';

export const DFX_TENANT = { tenantId: 'tn_revgen', name: 'RevGen billing (synthetic)' };
export const DFX_PRACTICES = [
  { clientId: 'cl_dfx_pine', name: 'Pine Street Dental (synthetic)' },
  { clientId: 'cl_dfx_harbor', name: 'Harbor Family Dentistry (synthetic)' },
  { clientId: 'cl_dfx_cedar', name: 'Cedar Smiles (synthetic)' },
];
export const DFX_USERS: { userId: string; displayName: string; grants: [string, string, string][] }[] = [
  { userId: 'u_dfx_bailey', displayName: 'Bailey (RevGen biller)', grants: [['tn_revgen', 'cl_dfx_pine', 'specialist'], ['tn_revgen', 'cl_dfx_harbor', 'specialist']] },
  { userId: 'u_dfx_lee', displayName: 'Lee (RevGen lead)', grants: DFX_PRACTICES.flatMap((p) => [['tn_revgen', p.clientId, 'reviewer'], ['tn_revgen', p.clientId, 'supervisor']] as [string, string, string][]) },
  { userId: 'u_dfx_owen', displayName: 'Owen (practice owner, Pine Street)', grants: [['tn_revgen', 'cl_dfx_pine', 'auditor']] },
];

const INSURERS = [
  { insurer: 'Northwind Dental', plans: ['PPO Gold', 'PPO Basic'] },
  { insurer: 'Bluefin Benefits', plans: ['Dental Plus'] },
  { insurer: 'Summit Mutual', plans: ['Choice PPO'] },
];
// [code, 2025 fee, 2026 fee, cheaper code the insurer may pay instead]
const CODES: [string, number, number, string | null][] = [
  ['D0120', 4800, 5000, null], ['D0150', 8200, 8600, null], ['D0274', 6100, 6400, null], ['D1110', 9800, 10300, null],
  ['D2391', 17500, 18200, 'D2140'], ['D2140', 13000, 13600, null], ['D2740', 102000, 106000, 'D2750'], ['D2750', 94000, 97500, null],
  ['D3330', 98000, 101500, null], ['D4341', 21000, 22000, null], ['D7140', 16000, 16800, null],
];
const NO_FEE_CODE = 'D2950'; // a real CDT code with no contract fee loaded: "fee needed"

export type Planted = 'clean' | 'deductible_only' | 'contract_short' | 'payment_short' | 'both_short' | 'downcode' | 'denial' | 'denial_appealed' | 'fee_needed' | 'data_needed' | 'old_fee';
export interface Answer { scenario: Planted; kind: 'short_payment' | 'downcode' | 'denial' | null; state: 'counted' | 'fee_needed' | 'data_needed' | 'appealed' | 'no_difference'; amountCents: number }

function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
}

const money = (c: number) => (c / 100).toFixed(2);
const csvCell = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

export function feesCsv(): string {
  const rows = ['insurer,plan,procedure_code,fee,start_date,end_date'];
  INSURERS.forEach((ins, i) => ins.plans.forEach((plan, j) => CODES.forEach(([code, f25, f26]) => {
    const bump = (i * 3 + j) * 150; // each plan has its own schedule
    rows.push([ins.insurer, plan, code, money(f25 + bump), '2025-01-01', '2025-12-31'].map(csvCell).join(','));
    rows.push([ins.insurer, plan, code, money(f26 + bump), '2026-01-01', '2026-12-31'].map(csvCell).join(','));
  })));
  return rows.join('\n') + '\n';
}

function feeFor(insurer: string, plan: string, code: string, date: string): number {
  const i = INSURERS.findIndex((x) => x.insurer === insurer);
  const j = INSURERS[i].plans.indexOf(plan);
  const c = CODES.find((x) => x[0] === code)!;
  return (date < '2026-01-01' ? c[1] : c[2]) + (i * 3 + j) * 150;
}

export function appealRulesCsv(): string {
  // Only two insurers have given us an appeal window; Summit Mutual has not, so its deadlines stay hidden.
  return ['insurer,plan,days,given_by', 'Northwind Dental,*,180,RevGen', 'Bluefin Benefits,Dental Plus,90,Bluefin Benefits provider manual (synthetic)'].join('\n') + '\n';
}

const MIX: [Planted, number][] = [
  ['clean', 30], ['deductible_only', 14], ['contract_short', 12], ['payment_short', 9], ['both_short', 6], ['downcode', 6],
  ['denial', 8], ['denial_appealed', 4], ['fee_needed', 4], ['data_needed', 3], ['old_fee', 4],
];

export interface Dataset { claimsCsv: string; feesCsv: string; appealRulesCsv: string; answers: Map<string, Answer>; fileTotals: { billed: number; allowed: number; paid: number } }

export function generate(opts: { lines: number; seed?: number; practiceId?: string; withPracticeColumn?: boolean }): Dataset {
  const r = rng(opts.seed ?? 7);
  const pick = <T,>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)];
  const weightTotal = MIX.reduce((a, [, w]) => a + w, 0);
  const scenario = (): Planted => { let x = r() * weightTotal; for (const [s, w] of MIX) { if ((x -= w) < 0) return s; } return 'clean'; };
  const header = ['claim_number', 'line_number', ...(opts.withPracticeColumn ? ['practice_id'] : []), 'insurer', 'plan', 'procedure_code', 'tooth', 'treatment_date', 'sent_date', 'billed',
    'decision_date', 'paid_code', 'allowed', 'paid', 'patient_share', 'other_insurance', 'agreed_adjustment', 'adjustment_codes', 'denial_code', 'appeal_date'];
  const rows = [header.join(',')];
  const answers = new Map<string, Answer>();
  const totals = { billed: 0, allowed: 0, paid: 0 };
  let claim = 0;
  let line = 0;
  for (let n = 0; n < opts.lines; n++) {
    if (line === 0 || line >= 1 + Math.floor(r() * 3)) { claim++; line = 0; }
    line++;
    const ins = pick(INSURERS);
    const plan = pick(ins.plans);
    const sc = scenario();
    const year = sc === 'old_fee' ? 2025 : r() < 0.25 ? 2025 : 2026;
    const month = 1 + Math.floor(r() * 11);
    const day = 1 + Math.floor(r() * 27);
    const treated = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const decided = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const candidates = sc === 'downcode' ? CODES.filter((c) => c[3]) : CODES;
    const [code0, , , cheaper] = pick(candidates);
    const code = sc === 'fee_needed' ? NO_FEE_CODE : code0;
    const fee = sc === 'fee_needed' ? 25000 : feeFor(ins.insurer, plan, code, treated);
    const billed = Math.round(fee * (1.25 + r() * 0.3));
    const coins = pick([0, 0.2, 0.5]);
    let allowed: number | null = fee, pt: number | null = Math.round(fee * coins), paid: number | null = fee - Math.round(fee * coins);
    let paidCode = '', denial = '', appeal = '', adjCodes = 'CO-45';
    let answer: Answer = { scenario: sc, kind: null, state: 'no_difference', amountCents: 0 };
    const short = () => 500 + Math.floor(r() * 40) * 250; // $5.00 to $102.50
    switch (sc) {
      case 'clean': case 'old_fee': break;
      case 'deductible_only': { const ded = Math.min(5000, fee); pt = ded + Math.round((fee - ded) * coins); paid = fee - pt; adjCodes = 'CO-45,PR-1'; break; }
      case 'contract_short': { const d = Math.min(short(), fee - 100); allowed = fee - d; pt = Math.round(allowed * coins); paid = allowed - pt; answer = { scenario: sc, kind: 'short_payment', state: 'counted', amountCents: d }; break; }
      case 'payment_short': { const d = Math.min(short(), paid - 1); paid = paid - d; answer = { scenario: sc, kind: 'short_payment', state: 'counted', amountCents: d }; break; }
      case 'both_short': { const d1 = Math.min(short(), fee - 200); allowed = fee - d1; pt = Math.round(allowed * coins); const d2 = Math.min(short(), allowed - pt - 1); paid = allowed - pt - d2; answer = { scenario: sc, kind: 'short_payment', state: 'counted', amountCents: d1 + d2 }; break; }
      case 'downcode': { paidCode = cheaper!; allowed = feeFor(ins.insurer, plan, cheaper!, treated); pt = Math.round(allowed * coins); paid = allowed - pt; adjCodes = 'CO-45,N10'; answer = { scenario: sc, kind: 'downcode', state: 'counted', amountCents: fee - allowed }; break; }
      case 'denial': case 'denial_appealed': {
        allowed = 0; pt = 0; paid = 0; denial = pick(['CO-29', 'CO-197', 'CO-96', 'CO-252']); adjCodes = denial;
        if (sc === 'denial_appealed') appeal = `${year}-${String(month + 1).padStart(2, '0')}-28`;
        answer = { scenario: sc, kind: 'denial', state: sc === 'denial' ? 'counted' : 'appealed', amountCents: sc === 'denial' ? fee : 0 };
        break;
      }
      case 'fee_needed': answer = { scenario: sc, kind: 'short_payment', state: 'fee_needed', amountCents: 0 }; break;
      case 'data_needed': pt = null; answer = { scenario: sc, kind: 'short_payment', state: 'data_needed', amountCents: 0 }; break;
    }
    const claimNumber = `SYN-${String(opts.seed ?? 7).padStart(2, '0')}-${String(claim).padStart(6, '0')}`;
    totals.billed += billed; totals.allowed += allowed ?? 0; totals.paid += paid ?? 0;
    const cells = [claimNumber, String(line), ...(opts.withPracticeColumn ? [opts.practiceId ?? ''] : []), ins.insurer, plan, code, pick(['', '3', '14', '19', '30', 'UR', 'LL']), treated, treated, money(billed),
      decided, paidCode, allowed === null ? '' : money(allowed), paid === null ? '' : money(paid), pt === null ? '' : money(pt), '', '', adjCodes, denial, appeal];
    rows.push(cells.map(csvCell).join(','));
    answers.set(`${claimNumber}#${line}`, answer);
  }
  return { claimsCsv: rows.join('\n') + '\n', feesCsv: feesCsv(), appealRulesCsv: appealRulesCsv(), answers, fileTotals: totals };
}

/** Files offered on the Load screen in the synthetic environment. */
export function sampleFiles(clientId: string) {
  const seed = 11 + DFX_PRACTICES.findIndex((p) => p.clientId === clientId);
  const d = generate({ lines: 240, seed: seed > 10 ? seed : 11 });
  const blocked = 'claim_number,line_number,patient_name,date_of_birth,insurer,plan,procedure_code,treatment_date,billed\nSYN-X-1,1,Invented Person,1980-01-01,Northwind Dental,PPO Gold,D1110,2026-03-02,120.00\n';
  return {
    claims: { name: `${clientId}-claims.csv`, csv: d.claimsCsv },
    fees: { name: `${clientId}-contract-fees.csv`, csv: d.feesCsv },
    appealRules: { name: `${clientId}-appeal-rules.csv`, csv: d.appealRulesCsv },
    refused: { name: 'refused-example.csv', csv: blocked },
    note: `Invented data. Billed ${formatCents(d.fileTotals.billed)} across ${d.answers.size} lines.`,
  };
}

const HEADER = ['claim_number', 'line_number', 'insurer', 'plan', 'procedure_code', 'tooth', 'treatment_date', 'sent_date', 'billed',
  'decision_date', 'paid_code', 'allowed', 'paid', 'patient_share', 'other_insurance', 'agreed_adjustment', 'adjustment_codes', 'denial_code', 'appeal_date'];

function addDaysIso(date: string, days: number) {
  return new Date(Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10)) + days * 86_400_000).toISOString().slice(0, 10);
}

/** Base rows of one invented daily export: claims decided on or before the day, some long enough ago that their appeal window closes soon. */
function dailyRows(date: string, perDay: number): string[][] {
  const r = rng(Number(date.replace(/-/g, '')));
  const pick = <T,>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)];
  const rows: string[][] = [];
  for (let n = 1; n <= perDay; n++) {
    const ins = pick(INSURERS.slice(0, 2)); // the two insurers that gave an appeal window
    const plan = pick(ins.plans);
    const window = ins.insurer === 'Northwind Dental' ? 180 : 90;
    const ago = pick([1, 3, 20, window - 4, window - 10, window - 25]); // some findings come due within two weeks
    const decided = addDaysIso(date, -ago);
    const treated = addDaysIso(decided, -21);
    const [code] = pick(CODES);
    const fee = feeFor(ins.insurer, plan, code, treated);
    const pt = Math.round(fee * pick([0, 0.2, 0.5]));
    let allowed = fee, paid = fee - pt, denial = '', adj = 'CO-45';
    const sc = pick(['clean', 'clean', 'contract_short', 'payment_short', 'denial']);
    if (sc === 'contract_short') { allowed = fee - Math.min(750 + Math.floor(r() * 20) * 250, Math.floor(fee / 2)); paid = allowed - Math.round(allowed * (pt / fee)); }
    if (sc === 'payment_short') paid -= Math.min(500 + Math.floor(r() * 20) * 250, Math.floor(paid / 2));
    if (sc === 'denial') { allowed = 0; paid = 0; denial = pick(['CO-29', 'CO-197', 'CO-252']); adj = denial; }
    const ptOut = sc === 'denial' ? 0 : sc === 'contract_short' ? allowed - paid : pt;
    rows.push([`SYN-D${date.replace(/-/g, '')}-${String(n).padStart(4, '0')}`, '1', ins.insurer, plan, code, '', treated, treated, money(Math.round(fee * 1.3)),
      decided, '', money(allowed), money(paid), money(ptOut), '', '', adj, denial, '']);
  }
  return rows;
}

/**
 * One invented Oryx daily export for a practice day (DenyFix 2.1): new lines decided by that day,
 * plus two lines from the day before whose payment was corrected (changed lines).
 */
export function dailyExport(date: string, perDay = 12): { name: string; csv: string; newLines: number; changedLines: number } {
  const rows = dailyRows(date, perDay);
  const changed = dailyRows(addDaysIso(date, -1), perDay).filter((x) => !x[17]).slice(0, 2)
    .map((x) => { const y = [...x]; y[12] = money(Math.max(0, Math.round(Number(y[12]) * 100) - 1500)); y[16] = 'CO-45,CO-253'; return y; });
  const all = [...rows, ...changed];
  return { name: `oryx-daily-${date}.csv`, csv: [HEADER.join(','), ...all.map((c) => c.map(csvCell).join(','))].join('\n') + '\n', newLines: rows.length, changedLines: changed.length };
}
