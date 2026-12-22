import { describe, expect, it } from 'vitest';
import { neutralize, raw, text, toCsv } from './csv.js';

describe('CSV export (BR-46)', () => {
  it('neutralizes text that a spreadsheet would run as a formula', () => {
    for (const bad of ['=HYPERLINK("http://x")', '+91 call', '-2+3', '@SUM(A1)', '\tx', '\rx', '＝1+1']) {
      expect(neutralize(bad).startsWith("'")).toBe(true);
    }
    expect(neutralize('Dinner at Café')).toBe('Dinner at Café');
  });

  it('quotes commas, quotes and new lines; keeps amounts numeric; adds a BOM', () => {
    const out = toCsv(['title', 'amount_inr'], [[text('Rent, May "flat"'), raw('-0.05')], [text('=1+2'), raw('1200.00')]]).toString('utf8');
    expect(out).toBe('\uFEFFtitle,amount_inr\r\n"Rent, May ""flat""",-0.05\r\n\'=1+2,1200.00\r\n');
  });
});
