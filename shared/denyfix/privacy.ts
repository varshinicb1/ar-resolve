// Loader privacy screen (ADR 0130, requirements "The data we need: Not needed"). DenyFix needs no
// patient names, birth dates, social security numbers, X-rays, clinical notes, or card or bank
// details. A file that carries any of them is rejected whole: nothing from it is stored, and the
// refusal names the column and line but never repeats the value.
//
// This is a screen, not de-identification. Claim numbers and treatment dates can still point to
// a patient, so everything that passes is still handled as patient health information.

export interface PrivacyHit { kind: 'column' | 'value'; category: string; column: string; line?: number }

const COLUMN_RULES: { category: string; test: (h: string) => boolean }[] = [
  { category: 'patient name', test: (h) => /(^|_)(first|last|middle|full|given|family|sur)_?name($|_)/.test(h) || /(patient|subscriber|insured|member|guarantor|responsible_party|policy_holder|policyholder)_?name/.test(h) || h === 'name' || h === 'patient' },
  { category: 'birth date', test: (h) => /(^|_)(dob|birth|birthdate|birthday|date_of_birth)($|_)/.test(h) || h.includes('birth') },
  { category: 'social security number', test: (h) => /(^|_)(ssn|sin|social_security|social_sec)($|_)/.test(h) || h.includes('social_security') },
  { category: 'card details', test: (h) => /(^|_)(card|card_number|cc|ccn|pan|cvv|cvc|cvv2|credit_card|debit_card|card_expiry|expiration)($|_)/.test(h) || h.includes('credit_card') },
  { category: 'bank details', test: (h) => /(^|_)(bank|routing|aba|iban|swift|bic|account_number|acct_number|acct_no|checking|savings)($|_)/.test(h) },
  { category: 'clinical notes or images', test: (h) => /(^|_)(clinical_note|clinical_notes|chart_note|notes|narrative|xray|x_ray|radiograph|image|images|attachment)($|_)/.test(h) },
  { category: 'contact details', test: (h) => /(^|_)(email|e_mail|phone|telephone|mobile|street|address|address1|address2|zip|postal_code)($|_)/.test(h) },
];

const SSN_VALUE = /(^|[^\d])\d{3}-\d{2}-\d{4}([^\d]|$)/;
const CARDISH = /(?:\d[ -]?){13,19}/g;

export function luhn(digits: string): boolean {
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (dbl) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
    dbl = !dbl;
  }
  return digits.length >= 13 && sum % 10 === 0;
}

export function screenHeader(header: string[]): PrivacyHit[] {
  const hits: PrivacyHit[] = [];
  for (const h of header) {
    const rule = COLUMN_RULES.find((r) => r.test(h));
    if (rule) hits.push({ kind: 'column', category: rule.category, column: h });
  }
  return hits;
}

/** Scans one cell. Money and date columns are skipped by the caller. */
export function screenValue(value: string): string | null {
  if (SSN_VALUE.test(value)) return 'social security number';
  for (const m of value.match(CARDISH) ?? []) {
    const digits = m.replace(/[ -]/g, '');
    if (digits.length >= 13 && digits.length <= 19 && luhn(digits)) return 'card number';
  }
  return null;
}

export function screenRecords(header: string[], records: { line: number; cells: string[] }[], skipColumns: ReadonlySet<string>, limit = 20): PrivacyHit[] {
  const hits: PrivacyHit[] = [];
  const cols = header.map((h, i) => [h, i] as const).filter(([h]) => !skipColumns.has(h));
  for (const r of records) {
    for (const [h, i] of cols) {
      const cat = screenValue(r.cells[i] ?? '');
      if (cat) { hits.push({ kind: 'value', category: cat, column: h, line: r.line }); if (hits.length >= limit) return hits; }
    }
  }
  return hits;
}
