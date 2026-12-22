// DenyFix 2.4: scanned insurer letters (ADR 0131). The letter's text comes from a scan and is
// untrusted evidence: it is read for a few labelled values and never followed as instructions.
// Every value read from it waits as "unchecked". Only when a person has confirmed or corrected every
// value does the letter change its claim line, and only then can the totals move.
//
// Status: the reader below is a Mocked stand-in (labelled patterns) for the planned Google Cloud
// Document AI or Gemini reader; nothing is sent anywhere. Swapping it does not change the rule
// that a person checks each value before it counts.
import { type Db, all, one, run } from '../db/db.ts';
import { AppError, conflict, invalid, newId, notFound, nowIso, sha256 } from '../util.ts';
import { requirePerm, type Scope } from '../services/auth.ts';
import { audit } from '../services/audit.ts';
import { parseCents, parseDate, formatCents } from '../../shared/denyfix/values.ts';
import { screenValue } from '../../shared/denyfix/privacy.ts';
import { recompute } from './findings.ts';
import { ptx } from './store.ts';

export const READER = Object.freeze({ id: 'mock-letter-reader', version: 1, status: 'Mocked', note: 'Stand-in for Google Cloud Document AI or Gemini. Runs locally; nothing leaves the system.' });

export type Field = 'allowed' | 'paid' | 'patient_share' | 'denial_code' | 'decision_date';
const MONEY: Field[] = ['allowed', 'paid', 'patient_share'];
const COLUMN: Record<Field, string> = { allowed: 'allowed_cents', paid: 'paid_cents', patient_share: 'patient_share_cents', denial_code: 'denial_code', decision_date: 'decision_date' };

const LABELS: Record<Field, RegExp[]> = {
  allowed: [/^\s*(allowed(?: amount)?|amount allowed)\s*[:\-]\s*(.+)$/im],
  paid: [/^\s*(paid(?: amount)?|amount paid|payment(?: amount)?|plan paid)\s*[:\-]\s*(.+)$/im],
  patient_share: [/^\s*(patient (?:share|responsibility|portion)|member responsibility)\s*[:\-]\s*(.+)$/im],
  denial_code: [/^\s*(denial (?:reason|code)|reason code)\s*[:\-]\s*([A-Z]{2}-\d{1,3})\b.*$/im],
  decision_date: [/^\s*(date of (?:decision|determination)|decision date|processed(?: on)?)\s*[:\-]\s*(.+)$/im],
};
// Labels that mean the letter carries personal details DenyFix does not keep.
const PERSONAL = /^\s*(patient(?: name)?|member(?: name)?|subscriber(?: name)?|date of birth|dob|birth ?date|address|phone)\s*[:\-]/im;

export interface ReadValue { field: Field; value: string; text: string; confidence: number }

/** The Mocked reader: labelled lines only, each with the text it came from. */
export function readLetter(text: string): { claimNumber: string | null; lineNumber: string | null; values: ReadValue[] } {
  const claim = /^\s*claim(?: number| no\.?| #)?\s*[:\-#]\s*([A-Z0-9][A-Z0-9-]{3,40})\s*$/im.exec(text);
  const line = /^\s*(?:service )?line(?: number)?\s*[:\-#]\s*(\d{1,3})\s*$/im.exec(text);
  const values: ReadValue[] = [];
  for (const field of Object.keys(LABELS) as Field[]) {
    for (const re of LABELS[field]) {
      const m = re.exec(text);
      if (!m) continue;
      const raw = m[2].trim();
      let value: string | null = null;
      if (MONEY.includes(field)) { const c = parseCents(raw.replace(/^usd\s*/i, '')); value = c === null ? null : String(c); }
      else if (field === 'decision_date') value = parseDate(raw);
      else value = raw.toUpperCase();
      if (value !== null) values.push({ field, value, text: m[0].trim().slice(0, 200), confidence: m[1].length > 6 ? 0.9 : 0.75 });
      break;
    }
  }
  return { claimNumber: claim?.[1] ?? null, lineNumber: line?.[1] ?? null, values };
}

const shown = (f: string, v: string | null) => (v === null ? null : MONEY.includes(f as Field) ? formatCents(Number(v)) : v);

function letterOut(practice: Db, id: string) {
  const l = one<Record<string, any>>(practice, 'SELECT * FROM dfx_letters WHERE letter_id=?', id);
  if (!l) throw notFound('Letter');
  const fields = all<Record<string, any>>(practice, 'SELECT * FROM dfx_letter_fields WHERE letter_id=? ORDER BY field', id).map((f) => ({
    field: f.field, readValue: f.read_value, readShown: shown(f.field, f.read_value), readText: f.read_text, confidence: f.confidence,
    checkState: f.check_state, checkedValue: f.checked_value, checkedShown: shown(f.field, f.checked_value), checkedBy: f.checked_by, checkedAt: f.checked_at,
  }));
  return { letterId: l.letter_id, sourceName: l.source_name, text: l.text, reader: l.reader, claimNumber: l.claim_number, lineKey: l.line_key, state: l.state,
    receivedBy: l.received_by, receivedAt: l.received_at, fields, unchecked: fields.filter((f) => f.checkState === 'unchecked').length };
}

export function receiveLetter(control: Db, practice: Db, scope: Scope, input: { sourceName?: unknown; text?: unknown }) {
  requirePerm(scope, 'import');
  const text = String(input.text ?? '').replace(/\r\n/g, '\n');
  const sourceName = String(input.sourceName || 'scanned-letter.txt').slice(0, 120);
  if (text.trim().length < 20) throw invalid('The letter has no readable text');
  if (text.length > 50_000) throw invalid('The letter text is too long (50,000 characters at most)');
  const textSha = sha256(text);
  const hit = screenValue(text) ?? (PERSONAL.test(text) ? 'personal details (name, birth date, address or phone)' : null);
  if (hit) {
    audit(control, { tenantId: scope.tenantId, clientId: scope.clientId, actorId: scope.userId, objectType: 'dfx_letter', objectId: textSha.slice(0, 16), eventType: 'dfx_letter_privacy_rejected', details: { sourceName, category: hit } });
    throw new AppError(422, 'privacy_rejected', `This letter was refused and nothing from it was kept: it contains ${hit}. Black them out on the scan and load it again.`);
  }
  const prior = one<{ letter_id: string }>(practice, 'SELECT letter_id FROM dfx_letters WHERE text_sha256=?', textSha);
  if (prior) return { ...letterOut(practice, prior.letter_id), duplicate: true };
  const read = readLetter(text);
  let lineKey: string | null = null;
  if (read.claimNumber) {
    const lines = all<{ line_key: string; line_number: string }>(practice, 'SELECT line_key, line_number FROM dfx_claim_lines WHERE claim_number=?', read.claimNumber);
    const hitLine = read.lineNumber ? lines.find((l) => l.line_number === read.lineNumber) : lines.length === 1 ? lines[0] : undefined;
    lineKey = hitLine?.line_key ?? null;
  }
  const id = newId('dfl');
  ptx(practice, () => {
    run(practice, 'INSERT INTO dfx_letters VALUES (?,?,?,?,?,?,?,?,?,?)', id, sourceName, textSha, text, `${READER.id} v${READER.version} (${READER.status})`, read.claimNumber, lineKey,
      lineKey && read.values.length ? 'to_check' : 'not_matched', scope.userId, nowIso());
    for (const v of read.values) run(practice, 'INSERT INTO dfx_letter_fields (letter_id, field, read_value, read_text, confidence) VALUES (?,?,?,?,?)', id, v.field, v.value, v.text, v.confidence);
  });
  audit(control, { tenantId: scope.tenantId, clientId: scope.clientId, actorId: scope.userId, objectType: 'dfx_letter', objectId: id, eventType: 'dfx_letter_received',
    details: { sourceName, textSha256: textSha, claimNumber: read.claimNumber, matched: !!lineKey, fieldsRead: read.values.map((v) => v.field) } });
  return { ...letterOut(practice, id), duplicate: false };
}

export function listLetters(practice: Db, scope: Scope) {
  requirePerm(scope, 'view');
  return all<{ letter_id: string }>(practice, 'SELECT letter_id FROM dfx_letters ORDER BY received_at DESC LIMIT 100').map((r) => { const { text: _, ...rest } = letterOut(practice, r.letter_id); return rest; });
}

export function letterDetail(control: Db, practice: Db, scope: Scope, id: string) {
  requirePerm(scope, 'view');
  const out = letterOut(practice, id);
  audit(control, { tenantId: scope.tenantId, clientId: scope.clientId, actorId: scope.userId, objectType: 'dfx_letter', objectId: id, eventType: 'dfx_letter_viewed', details: {} });
  return out;
}

/** A person confirms the value read, or corrects it. When every value is checked the letter is applied. */
export function checkField(control: Db, practice: Db, scope: Scope, id: string, field: string, input: { decision?: unknown; value?: unknown }) {
  requirePerm(scope, 'dfx_check_letter');
  const result = ptx(practice, () => {
    const l = one<Record<string, any>>(practice, 'SELECT * FROM dfx_letters WHERE letter_id=?', id);
    if (!l) throw notFound('Letter');
    if (l.state !== 'to_check') throw conflict('letter_not_open', l.state === 'applied' ? 'This letter was already applied' : 'This letter does not match a claim line');
    const f = one<Record<string, any>>(practice, 'SELECT * FROM dfx_letter_fields WHERE letter_id=? AND field=?', id, field);
    if (!f) throw notFound('Field');
    let value: string;
    if (input.decision === 'confirm') value = f.read_value;
    else if (input.decision === 'correct') {
      const raw = String(input.value ?? '').trim();
      const v = MONEY.includes(field as Field) ? (() => { const c = parseCents(raw); return c === null ? null : String(c); })() : field === 'decision_date' ? parseDate(raw) : /^[A-Z]{2}-\d{1,3}$/.test(raw.toUpperCase()) ? raw.toUpperCase() : null;
      if (v === null) throw invalid(`That is not a valid ${field.replace('_', ' ')}`);
      value = v;
    } else throw invalid('decision must be confirm or correct');
    run(practice, 'UPDATE dfx_letter_fields SET check_state=?, checked_value=?, checked_by=?, checked_at=? WHERE letter_id=? AND field=?',
      input.decision === 'confirm' ? 'confirmed' : 'corrected', value, scope.userId, nowIso(), id, field);
    const left = one<{ n: number }>(practice, "SELECT count(*) n FROM dfx_letter_fields WHERE letter_id=? AND check_state='unchecked'", id)!.n;
    if (left) return { applied: false, lineKey: l.line_key as string };
    // Every value checked: apply the checked values to the claim line, with the letter as source.
    const fields = all<{ field: Field; checked_value: string }>(practice, 'SELECT field, checked_value FROM dfx_letter_fields WHERE letter_id=?', id);
    for (const x of fields) run(practice, `UPDATE dfx_claim_lines SET ${COLUMN[x.field]}=? WHERE line_key=?`, MONEY.includes(x.field) ? Number(x.checked_value) : x.checked_value, l.line_key);
    run(practice, 'UPDATE dfx_claim_lines SET source_name=?, content_sha256=?, updated_at=? WHERE line_key=?', `${l.source_name} (scanned letter, checked)`, sha256(`letter:${id}`), nowIso(), l.line_key);
    run(practice, "UPDATE dfx_letters SET state='applied' WHERE letter_id=?", id);
    return { applied: true, lineKey: l.line_key as string };
  });
  if (result.applied) recompute(practice, scope.userId, [result.lineKey]);
  audit(control, { tenantId: scope.tenantId, clientId: scope.clientId, actorId: scope.userId, objectType: 'dfx_letter', objectId: id, eventType: 'dfx_letter_field_checked',
    details: { field, decision: input.decision, applied: result.applied } });
  return letterOut(practice, id);
}

/** An invented letter for the synthetic demo, about a real line in this practice's invented data. */
export function sampleLetter(practice: Db): { name: string; text: string } | null {
  const l = one<Record<string, any>>(practice, "SELECT * FROM dfx_claim_lines WHERE denial_code='' AND paid_cents IS NOT NULL AND allowed_cents IS NOT NULL AND patient_share_cents IS NOT NULL ORDER BY claim_number LIMIT 1");
  if (!l) return null;
  return { name: `letter-${l.claim_number}.txt`, text: [
    `${l.insurer}`, 'Explanation of benefits (synthetic, invented)', '',
    `Claim number: ${l.claim_number}`, `Line: ${l.line_number}`, `Procedure: ${l.code}`, `Date of decision: ${l.decision_date ?? l.treatment_date}`, '',
    `Allowed amount: ${formatCents(l.allowed_cents)}`, `Patient responsibility: ${formatCents(l.patient_share_cents)}`, `Paid amount: ${formatCents(Math.max(0, l.paid_cents - 2500))}`, '',
    'Corrected payment after review. This letter is invented for the demo.',
  ].join('\n') };
}
