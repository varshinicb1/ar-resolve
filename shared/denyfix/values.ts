// Value parsing for DenyFix (ADR 0130). Money is integer cents parsed from text, never through
// floating point, so totals match the file to the cent. Dates are calendar dates (YYYY-MM-DD).

const MONEY = /^(-)?\$?\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?$/;

/** "$1,234.5" -> 123450. Returns null for anything that is not a plain dollar amount. */
export function parseCents(raw: string): number | null {
  const v = raw.trim();
  const m = MONEY.exec(v);
  if (!m) return null;
  const dollars = m[2].replace(/,/g, '');
  if (dollars.length > 11) return null; // above $99 billion is a data error, not a claim
  const cents = Number(dollars) * 100 + Number((m[3] ?? '').padEnd(2, '0') || 0);
  return m[1] ? -cents : cents;
}

export function formatCents(c: number): string {
  const sign = c < 0 ? '-' : '';
  const a = Math.abs(c);
  return `${sign}$${Math.floor(a / 100).toLocaleString('en-US')}.${String(a % 100).padStart(2, '0')}`;
}

/** Accepts YYYY-MM-DD or MM/DD/YYYY; returns YYYY-MM-DD, or null for an impossible date. */
export function parseDate(raw: string): string | null {
  const v = raw.trim();
  let y: number, mo: number, d: number;
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (m) { y = +m[1]; mo = +m[2]; d = +m[3]; } else {
    m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(v);
    if (!m) return null;
    mo = +m[1]; d = +m[2]; y = +m[3];
  }
  if (y < 1900 || y > 2200 || mo < 1 || mo > 12 || d < 1) return null;
  const dim = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  if (d > dim) return null;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

export function addDays(date: string, days: number): string {
  const t = Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10)) + days * 86_400_000;
  return new Date(t).toISOString().slice(0, 10);
}

/** CDT procedure codes are D followed by four digits (ADA). */
export const CDT_CODE = /^D\d{4}$/;
