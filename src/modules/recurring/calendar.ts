import { addDays, dateOnly, daysBetween, isoDate } from '../../common/dates/local-date.js';

export type Frequency = 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY';
export const FREQUENCIES: readonly Frequency[] = ['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'];

/**
 * BR-41 schedule calendar, on local 'YYYY-MM-DD' dates. A monthly or yearly
 * schedule keeps its original anchor day: Jan 31 → Feb 28/29 → Mar 31, and a
 * yearly Feb 29 falls on Feb 28 in non-leap years. Occurrence n is always
 * computed from the start, so short months never shift later dates.
 */
export interface Cadence {
  frequency: Frequency;
  startDate: string;
  anchorDay: number;
}

const daysInMonth = (year: number, month0: number) => new Date(Date.UTC(year, month0 + 1, 0)).getUTCDate();

function monthly(year: number, month0: number, anchorDay: number): string {
  const y = year + Math.floor(month0 / 12);
  const m = ((month0 % 12) + 12) % 12;
  return isoDate(new Date(Date.UTC(y, m, Math.min(anchorDay, daysInMonth(y, m)))));
}

/** Occurrence number n (0 = start date). */
export function nthOccurrence(c: Cadence, n: number): string {
  const s = dateOnly(c.startDate);
  switch (c.frequency) {
    case 'DAILY':
      return addDays(c.startDate, n);
    case 'WEEKLY':
      return addDays(c.startDate, 7 * n);
    case 'MONTHLY':
      return monthly(s.getUTCFullYear(), s.getUTCMonth() + n, c.anchorDay);
    case 'YEARLY':
      return monthly(s.getUTCFullYear() + n, s.getUTCMonth(), c.anchorDay);
  }
}

/** The first occurrence on or after `date`. */
export function firstOnOrAfter(c: Cadence, date: string): string {
  if (date <= c.startDate) return c.startDate;
  const s = dateOnly(c.startDate);
  const d = dateOnly(date);
  let n: number;
  switch (c.frequency) {
    case 'DAILY':
      n = daysBetween(c.startDate, date);
      break;
    case 'WEEKLY':
      n = Math.floor(daysBetween(c.startDate, date) / 7);
      break;
    case 'MONTHLY':
      n = (d.getUTCFullYear() - s.getUTCFullYear()) * 12 + d.getUTCMonth() - s.getUTCMonth() - 1;
      break;
    case 'YEARLY':
      n = d.getUTCFullYear() - s.getUTCFullYear() - 1;
      break;
  }
  n = Math.max(0, n);
  while (nthOccurrence(c, n) < date) n++;
  return nthOccurrence(c, n);
}

/** The first occurrence strictly after `date`. */
export function nextAfter(c: Cadence, date: string): string {
  return firstOnOrAfter(c, addDays(date, 1));
}

/** Up to `count` occurrences from `from` (inclusive), stopping after the inclusive end date. */
export function upcoming(c: Cadence, from: string, count: number, endDate: string | null): string[] {
  const out: string[] = [];
  let next = firstOnOrAfter(c, from);
  while (out.length < count && (!endDate || next <= endDate)) {
    out.push(next);
    next = nextAfter(c, next);
  }
  return out;
}
