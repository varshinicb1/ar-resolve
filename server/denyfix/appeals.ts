// DenyFix 2.3: appeal drafts (ADR 0131). A draft is written from a fixed template using only the
// facts of the claim line, the contract fee and the appeal window: no AI, nothing invented. Every
// amount, date, procedure code, reason code and number in the text must be one of those facts,
// including after a person edits it. A draft cannot be sent until a second person approves that
// exact text (its SHA-256) against that exact evidence (the finding's evidence hash). In phase 2
// "send" records a hand-off for RevGen to file; nothing is transmitted to an insurer.
import { type Db, all, one, run } from '../db/db.ts';
import { AppError, conflict, forbidden, invalid, newId, notFound, nowIso, sha256 } from '../util.ts';
import { requirePerm, type Scope } from '../services/auth.ts';
import { audit } from '../services/audit.ts';
import { formatCents } from '../../shared/denyfix/values.ts';
import type { Evaluation } from '../../shared/denyfix/rule.ts';
import { ptx } from './store.ts';

export const TEMPLATE = Object.freeze({ id: 'DFX-APPEAL', version: 1 });

export interface Fact { label: string; value: string }

// Anything that looks like a fact: money, dates, CDT codes, claim adjustment codes, claim numbers, other numbers.
const TOKEN = /\$\d[\d,]*\.\d{2}|\b\d{4}-\d{2}-\d{2}\b|\bD\d{4}\b|\b(?:CO|PR|OA|PI|CR)-\d{1,3}\b|\b[A-Z]{2,}(?:-[A-Z0-9]+)+\b|\b\d+(?:\.\d+)?\b/g;
export const tokensOf = (text: string) => [...text.matchAll(TOKEN)].map((m) => m[0]);

/** Tokens in the text that are not among the facts. Empty means every figure is backed by a fact. */
export function unsupported(body: string, facts: Fact[]): string[] {
  const allowed = new Set(facts.flatMap((f) => tokensOf(f.value)));
  for (const t of [...allowed]) for (const part of tokensOf(t.replace(/[-]/g, ' '))) allowed.add(part); // parts of a date or claim number
  return [...new Set(tokensOf(body).filter((t) => !allowed.has(t)))];
}

interface Row { [k: string]: any }

function factsFor(control: Db, practice: Db, scope: Scope, f: Row): Fact[] {
  const l = one<Row>(practice, 'SELECT * FROM dfx_claim_lines WHERE line_key=?', f.line_key)!;
  const e = JSON.parse(f.evaluation) as Evaluation;
  const practiceName = one<{ name: string }>(control, 'SELECT name FROM clients WHERE tenant_id=? AND client_id=?', scope.tenantId, scope.clientId)?.name ?? scope.clientId;
  const facts: Fact[] = [
    { label: 'Practice', value: practiceName },
    { label: 'Insurer', value: l.insurer }, { label: 'Plan', value: l.plan },
    { label: 'Claim', value: l.claim_number }, { label: 'Line', value: String(l.line_number) },
    { label: 'Procedure billed', value: l.code }, { label: 'Treatment date', value: l.treatment_date },
  ];
  if (l.tooth) facts.push({ label: 'Tooth or area', value: l.tooth });
  if (l.decision_date) facts.push({ label: 'Decision date', value: l.decision_date });
  if (e.fee) facts.push({ label: 'Contract fee', value: formatCents(e.fee.feeCents) });
  if (f.kind === 'denial') facts.push({ label: 'Denial reason', value: l.denial_code });
  else {
    if (l.paid_code && l.paid_code !== l.code) facts.push({ label: 'Procedure paid', value: l.paid_code });
    facts.push({ label: 'Allowed', value: formatCents(l.allowed_cents) }, { label: 'Paid', value: formatCents(l.paid_cents) }, { label: 'Patient share', value: formatCents(l.patient_share_cents) });
    if (l.other_insurance_cents) facts.push({ label: 'Other insurance', value: formatCents(l.other_insurance_cents) });
    if (l.agreed_adjustment_cents) facts.push({ label: 'Agreed adjustments', value: formatCents(l.agreed_adjustment_cents) });
  }
  facts.push({ label: 'Amount owed', value: formatCents(f.amount_cents) });
  if (f.deadline) facts.push({ label: 'Appeal deadline', value: f.deadline });
  return facts;
}

export function writeDraft(facts: Fact[], kind: string): string {
  const v = (label: string) => facts.find((f) => f.label === label)?.value ?? '';
  const has = (label: string) => facts.some((f) => f.label === label);
  const out = [
    `To: ${v('Insurer')}, provider appeals`,
    `Re: Request for reconsideration, claim ${v('Claim')}, line ${v('Line')}`,
    '',
    `${v('Practice')} asks ${v('Insurer')} to review this claim line under the ${v('Plan')} contract.`,
    '',
    `Procedure ${v('Procedure billed')}${has('Tooth or area') ? `, tooth or area ${v('Tooth or area')}` : ''}, treated on ${v('Treatment date')}.`,
    `The contract fee in force on that date is ${v('Contract fee')}.`,
  ];
  if (kind === 'denial') out.push(`The line was denied with reason ${v('Denial reason')}${has('Decision date') ? ` on ${v('Decision date')}` : ''}. Under the contract the line is payable at ${v('Contract fee')}.`);
  else {
    if (has('Procedure paid')) out.push(`The line was billed as ${v('Procedure billed')} and paid as ${v('Procedure paid')}.`);
    out.push(`${v('Insurer')} allowed ${v('Allowed')} and paid ${v('Paid')}. The patient share is ${v('Patient share')}.`);
    if (has('Other insurance')) out.push(`Other insurance paid ${v('Other insurance')}.`);
    if (has('Agreed adjustments')) out.push(`Agreed adjustments total ${v('Agreed adjustments')}.`);
  }
  out.push('', `Please reprocess the line and pay the ${v('Amount owed')} still owed under the contract.`);
  if (has('Appeal deadline')) out.push(`This request is made before the appeal deadline of ${v('Appeal deadline')}.`);
  out.push('', v('Practice'), 'Prepared by RevGen billing on behalf of the practice.');
  return out.join('\n');
}

const draftOut = (control: Db, d: Row) => {
  const name = (u: string | null) => (u ? one<{ display_name: string }>(control, 'SELECT display_name FROM users WHERE user_id=?', u)?.display_name ?? u : null);
  return {
    draftId: d.draft_id, findingId: d.finding_id, version: d.version, state: d.state, body: d.body, facts: JSON.parse(d.facts) as Fact[], draftSha256: d.draft_sha256,
    evidenceSha256: d.evidence_sha256, templateVersion: d.template_version, createdBy: d.created_by, createdByName: name(d.created_by), createdAt: d.created_at,
    approvedBy: d.approved_by, approvedByName: name(d.approved_by), approvedAt: d.approved_at, sentBy: d.sent_by, sentByName: name(d.sent_by), sentAt: d.sent_at, handoffRef: d.handoff_ref,
  };
};

function finding(practice: Db, findingId: string): Row {
  const f = one<Row>(practice, 'SELECT * FROM dfx_findings WHERE finding_id=?', findingId);
  if (!f) throw notFound('Finding');
  if (f.state !== 'counted') throw conflict('not_appealable', 'Only a finding that adds money can be appealed');
  if (f.review === 'wrong') throw conflict('marked_wrong', 'This finding was marked wrong');
  return f;
}

export function listDrafts(control: Db, practice: Db, scope: Scope, findingId: string) {
  requirePerm(scope, 'view');
  return all<Row>(practice, 'SELECT * FROM dfx_appeal_drafts WHERE finding_id=? ORDER BY version DESC', findingId).map((d) => draftOut(control, d));
}

/** Creates a new version: from the template when body is absent, or a person's edit of the text. */
export function saveDraft(control: Db, practice: Db, scope: Scope, findingId: string, input: { body?: unknown }) {
  requirePerm(scope, 'dfx_draft_appeal');
  const d = ptx(practice, () => {
    const f = finding(practice, findingId);
    if (one(practice, "SELECT 1 FROM dfx_appeal_drafts WHERE finding_id=? AND state='sent'", findingId)) throw conflict('already_sent', 'An appeal for this finding was already sent');
    const facts = factsFor(control, practice, scope, f);
    const body = input.body === undefined ? writeDraft(facts, f.kind) : String(input.body).replace(/\r\n/g, '\n').trim();
    if (body.length < 40 || body.length > 8000) throw invalid('The appeal text must be between 40 and 8,000 characters');
    const extra = unsupported(body, facts);
    if (extra.length) throw new AppError(422, 'unsupported_fact', `The text has figures that are not facts of this claim: ${extra.join(', ')}. Use only the facts listed.`, { unsupported: extra });
    const version = (one<{ v: number | null }>(practice, 'SELECT max(version) v FROM dfx_appeal_drafts WHERE finding_id=?', findingId)?.v ?? 0) + 1;
    run(practice, "UPDATE dfx_appeal_drafts SET state='replaced' WHERE finding_id=? AND state IN ('draft','approved')", findingId);
    const id = newId('dfd');
    const draftSha = sha256(body);
    run(practice, `INSERT INTO dfx_appeal_drafts (draft_id, finding_id, version, body, facts, draft_sha256, evidence_sha256, template_version, state, created_by, created_at)
      VALUES (?,?,?,?,?,?,?,?, 'draft', ?, ?)`, id, findingId, version, body, JSON.stringify(facts), draftSha, f.evidence_sha256, TEMPLATE.version, scope.userId, nowIso());
    run(practice, 'INSERT INTO dfx_finding_events (finding_id, event, actor_id, details, at) VALUES (?,?,?,?,?)', findingId, 'appeal_drafted', scope.userId,
      JSON.stringify({ draftId: id, version, draftSha256: draftSha, edited: input.body !== undefined }), nowIso());
    return one<Row>(practice, 'SELECT * FROM dfx_appeal_drafts WHERE draft_id=?', id)!;
  });
  audit(control, { tenantId: scope.tenantId, clientId: scope.clientId, actorId: scope.userId, objectType: 'dfx_appeal_draft', objectId: d.draft_id, eventType: 'dfx_appeal_drafted',
    details: { findingId, version: d.version, draftSha256: d.draft_sha256, evidenceSha256: d.evidence_sha256 } });
  return draftOut(control, d);
}

function current(practice: Db, draftId: string): Row {
  const d = one<Row>(practice, 'SELECT * FROM dfx_appeal_drafts WHERE draft_id=?', draftId);
  if (!d) throw notFound('Appeal draft');
  return d;
}

/** A second person approves this exact text against this exact evidence. */
export function approveDraft(control: Db, practice: Db, scope: Scope, draftId: string, input: { draftSha256?: unknown }) {
  requirePerm(scope, 'dfx_approve_appeal');
  const d = ptx(practice, () => {
    const d = current(practice, draftId);
    if (d.state === 'approved' && d.approved_by === scope.userId) return d;
    if (d.state !== 'draft') throw conflict('not_a_draft', d.state === 'replaced' ? 'A newer version of this appeal exists' : `This appeal is already ${d.state}`);
    if (d.created_by === scope.userId) throw forbidden('The person who wrote or last edited an appeal cannot approve it');
    if (input.draftSha256 !== d.draft_sha256) throw conflict('stale_draft', 'The text changed after you opened it. Read it again.');
    const f = finding(practice, d.finding_id);
    if (f.evidence_sha256 !== d.evidence_sha256) throw conflict('evidence_changed', 'The claim, fee or rule behind this appeal changed. Make a new draft.');
    run(practice, "UPDATE dfx_appeal_drafts SET state='approved', approved_by=?, approved_at=?, approved_sha256=? WHERE draft_id=?", scope.userId, nowIso(), d.draft_sha256, draftId);
    run(practice, 'INSERT INTO dfx_finding_events (finding_id, event, actor_id, details, at) VALUES (?,?,?,?,?)', d.finding_id, 'appeal_approved', scope.userId,
      JSON.stringify({ draftId, version: d.version, draftSha256: d.draft_sha256 }), nowIso());
    return current(practice, draftId);
  });
  audit(control, { tenantId: scope.tenantId, clientId: scope.clientId, actorId: scope.userId, objectType: 'dfx_appeal_draft', objectId: draftId, eventType: 'dfx_appeal_approved',
    details: { findingId: d.finding_id, draftSha256: d.draft_sha256, evidenceSha256: d.evidence_sha256 } });
  return draftOut(control, d);
}

/** Hand-off for filing. Refused unless approved, and the approved hash still matches text and evidence. Idempotent. */
export function sendDraft(control: Db, practice: Db, scope: Scope, draftId: string, input: { draftSha256?: unknown }) {
  requirePerm(scope, 'dfx_send_appeal');
  let fresh = false;
  const d = ptx(practice, () => {
    const d = current(practice, draftId);
    if (d.state === 'sent') return d;
    if (d.state !== 'approved') throw conflict('not_approved', 'This appeal has not been approved. A second person must approve it before it can be sent.');
    if (input.draftSha256 !== d.draft_sha256 || d.approved_sha256 !== d.draft_sha256 || sha256(d.body) !== d.draft_sha256) throw conflict('stale_draft', 'The text is not the one that was approved');
    const f = finding(practice, d.finding_id);
    if (f.evidence_sha256 !== d.evidence_sha256) throw conflict('evidence_changed', 'The claim, fee or rule behind this appeal changed after approval. Make a new draft.');
    const ref = `handoff-${d.draft_sha256.slice(0, 12)}`;
    run(practice, "UPDATE dfx_appeal_drafts SET state='sent', sent_by=?, sent_at=?, handoff_ref=? WHERE draft_id=?", scope.userId, nowIso(), ref, draftId);
    run(practice, 'INSERT INTO dfx_finding_events (finding_id, event, actor_id, details, at) VALUES (?,?,?,?,?)', d.finding_id, 'appeal_sent', scope.userId,
      JSON.stringify({ draftId, handoffRef: ref, transmitted: false }), nowIso());
    fresh = true;
    return current(practice, draftId);
  });
  if (fresh) audit(control, { tenantId: scope.tenantId, clientId: scope.clientId, actorId: scope.userId, objectType: 'dfx_appeal_draft', objectId: draftId, eventType: 'dfx_appeal_sent',
    details: { findingId: d.finding_id, draftSha256: d.draft_sha256, handoffRef: d.handoff_ref, transmitted: false, channel: 'mocked_handoff' } });
  return { ...draftOut(control, d), transmitted: false, note: 'Recorded for RevGen to file. Nothing was sent to the insurer from DenyFix.' };
}
