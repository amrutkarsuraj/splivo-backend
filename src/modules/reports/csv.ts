/**
 * CSV for spreadsheets (BR-46). Text cells that a spreadsheet would treat as a
 * formula (=, +, -, @, tab, CR) are prefixed with an apostrophe so they are
 * shown, never run. Amount cells are produced by us, so they stay numeric.
 */
const FORMULA_START = /^[=+\-@\t\r\uFF1D\uFF0B\uFF0D\uFF20]/;

export function neutralize(text: string): string {
  return FORMULA_START.test(text) ? `'${text}` : text;
}

function quote(cell: string): string {
  return /[",\r\n]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell;
}

export type Cell = { text: string } | { raw: string };
export const text = (v: string | null | undefined): Cell => ({ text: v ?? '' });
export const raw = (v: string): Cell => ({ raw: v });

/** UTF-8 with a byte-order mark so Excel shows names in any script correctly. */
export function toCsv(header: string[], rows: Cell[][]): Buffer {
  const lines = [header.join(',')];
  for (const r of rows) {
    lines.push(r.map((c) => ('raw' in c ? quote(c.raw) : quote(neutralize(c.text)))).join(','));
  }
  return Buffer.from(`\uFEFF${lines.join('\r\n')}\r\n`, 'utf8');
}
