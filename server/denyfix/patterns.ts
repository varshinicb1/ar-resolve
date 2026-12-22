// DenyFix 2.5: patterns (ADR 0131). A problem that repeats is named by insurer, treatment (CDT
// code) and kind, with the number of claims, so RevGen can raise it with the insurer once instead
// of claim by claim. Plain counting over counted findings that nobody marked wrong.
import { type Db, all } from '../db/db.ts';
import { requirePerm, type Scope } from '../services/auth.ts';
import { formatCents } from '../../shared/denyfix/values.ts';

export const PATTERNS = Object.freeze({ id: 'DFX-PATTERN', version: 1, minimumClaims: 3, groupBy: ['insurer', 'procedure_code', 'kind'] });

const KIND: Record<string, string> = { short_payment: 'paid short', downcode: 'paid as a cheaper code', denial: 'denied' };

export function patterns(practice: Db, scope: Scope) {
  requirePerm(scope, 'view');
  const rows = all<{ insurer: string; code: string; kind: string; claims: number; lines: number; cents: number; plans: string; paid_codes: string | null; denial_codes: string | null; first: string; last: string; ids: string }>(practice,
    `SELECT l.insurer, l.code, f.kind, count(DISTINCT l.claim_number) claims, count(*) lines, sum(f.amount_cents) cents,
       group_concat(DISTINCT l.plan) plans, group_concat(DISTINCT nullif(l.paid_code,'')) paid_codes, group_concat(DISTINCT nullif(l.denial_code,'')) denial_codes,
       min(l.treatment_date) first, max(l.treatment_date) last, group_concat(f.finding_id) ids
     FROM dfx_findings f JOIN dfx_claim_lines l USING (line_key)
     WHERE f.state='counted' AND f.review<>'wrong'
     GROUP BY l.insurer, l.code, f.kind HAVING count(DISTINCT l.claim_number) >= ?
     ORDER BY claims DESC, cents DESC`, PATTERNS.minimumClaims);
  return {
    rule: PATTERNS,
    items: rows.map((r) => ({
      insurer: r.insurer, code: r.code, kind: r.kind, claims: r.claims, lines: r.lines, cents: r.cents,
      plans: r.plans.split(','), paidCodes: r.paid_codes ? r.paid_codes.split(',') : [], denialCodes: r.denial_codes ? r.denial_codes.split(',') : [],
      firstTreated: r.first, lastTreated: r.last, findingIds: r.ids.split(',').slice(0, 50),
      sentence: `${r.insurer} ${KIND[r.kind]} on ${r.code} for ${r.claims} claims, ${formatCents(r.cents)} in all.`,
    })),
  };
}
