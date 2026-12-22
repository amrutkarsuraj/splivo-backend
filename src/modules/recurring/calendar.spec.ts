import { describe, expect, it } from 'vitest';
import { firstOnOrAfter, nextAfter, nthOccurrence, upcoming, type Cadence } from './calendar.js';

const c = (frequency: Cadence['frequency'], startDate: string): Cadence => ({
  frequency, startDate, anchorDay: Number(startDate.slice(8, 10)),
});

describe('recurrence calendar (BR-41)', () => {
  it('T25: Jan 31 monthly falls on the last day of February, then back to the 31st', () => {
    const m = c('MONTHLY', '2027-01-31');
    expect(upcoming(m, '2027-01-31', 4, null)).toEqual(['2027-01-31', '2027-02-28', '2027-03-31', '2027-04-30']);
    expect(upcoming(c('MONTHLY', '2028-01-31'), '2028-01-31', 2, null)).toEqual(['2028-01-31', '2028-02-29']);
  });

  it('a yearly Feb 29 uses Feb 28 in non-leap years and keeps Feb 29 in leap years', () => {
    const y = c('YEARLY', '2028-02-29');
    expect([0, 1, 2, 3, 4].map((n) => nthOccurrence(y, n))).toEqual([
      '2028-02-29', '2029-02-28', '2030-02-28', '2031-02-28', '2032-02-29',
    ]);
  });

  it('daily and weekly step from the start date', () => {
    expect(upcoming(c('DAILY', '2027-12-30'), '2027-12-30', 3, null)).toEqual(['2027-12-30', '2027-12-31', '2028-01-01']);
    expect(upcoming(c('WEEKLY', '2027-02-22'), '2027-03-01', 2, null)).toEqual(['2027-03-01', '2027-03-08']);
  });

  it('the end date is inclusive and nothing is produced after it', () => {
    expect(upcoming(c('MONTHLY', '2027-01-15'), '2027-01-01', 10, '2027-03-15')).toEqual(['2027-01-15', '2027-02-15', '2027-03-15']);
    expect(upcoming(c('MONTHLY', '2027-01-15'), '2027-01-01', 10, '2027-03-14')).toEqual(['2027-01-15', '2027-02-15']);
  });

  it('finds the next date from any day, which is what resume uses', () => {
    const m = c('MONTHLY', '2027-01-31');
    expect(firstOnOrAfter(m, '2027-02-01')).toBe('2027-02-28');
    expect(firstOnOrAfter(m, '2027-02-28')).toBe('2027-02-28');
    expect(nextAfter(m, '2027-02-28')).toBe('2027-03-31');
    expect(firstOnOrAfter(m, '2026-01-01')).toBe('2027-01-31');
    expect(nextAfter(c('YEARLY', '2028-02-29'), '2028-02-29')).toBe('2029-02-28');
    expect(nextAfter(c('WEEKLY', '2027-01-04'), '2027-01-06')).toBe('2027-01-11');
  });
});
