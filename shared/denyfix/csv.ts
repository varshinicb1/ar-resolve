// RFC 4180 CSV reader for DenyFix exports (ADR 0130). Quoted fields may hold commas, quotes ("")
// and line breaks. Each record keeps the 1-based line number it started on, so every finding can
// cite the exact source line. Plain rules only: no type guessing here.

export interface CsvRecord { line: number; cells: string[] }
export interface CsvTable { header: string[]; records: CsvRecord[] }

export class CsvError extends Error {
  line: number;
  constructor(message: string, line: number) { super(message); this.line = line; }
}

export function parseCsv(text: string): CsvTable {
  const src = text.replace(/^\uFEFF/, ''); // Excel byte-order mark
  const rows: CsvRecord[] = [];
  let cells: string[] = [];
  let cell = '';
  let quoted = false;
  let line = 1;
  let startLine = 1;
  let i = 0;
  const endCell = () => { cells.push(cell); cell = ''; };
  const endRow = () => {
    endCell();
    if (!(cells.length === 1 && cells[0].trim() === '')) rows.push({ line: startLine, cells });
    cells = [];
  };
  while (i < src.length) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') { cell += '"'; i += 2; continue; }
        quoted = false; i++; continue;
      }
      if (ch === '\n') line++;
      cell += ch; i++; continue;
    }
    if (ch === '"') {
      if (cell.trim() !== '') throw new CsvError('A quote appears in the middle of an unquoted value', line);
      cell = ''; quoted = true; i++; continue;
    }
    if (ch === ',') { endCell(); i++; continue; }
    if (ch === '\r' && src[i + 1] === '\n') { i++; continue; }
    if (ch === '\n' || ch === '\r') { endRow(); line++; startLine = line; i++; continue; }
    cell += ch; i++;
  }
  if (quoted) throw new CsvError('A quoted value is never closed', startLine);
  if (cell !== '' || cells.length) endRow();
  if (!rows.length) throw new CsvError('The file is empty', 1);
  const [head, ...records] = rows;
  return { header: head.cells.map(normalizeHeader), records };
}

/** "Treatment Date" / "treatment-date" / "TREATMENT_DATE" all become treatment_date. */
export function normalizeHeader(h: string): string {
  return h.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}
