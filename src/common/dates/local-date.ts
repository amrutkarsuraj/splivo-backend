import { Errors } from '../http/errors.js';

/**
 * Calendar dates (BR-41): server timestamps are UTC; expense, entry and
 * occurrence dates are local calendar days, carried as 'YYYY-MM-DD' strings
 * and stored in DATE columns (read back by Prisma as UTC midnight).
 */
export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const DEFAULT_TZ = 'Asia/Kolkata';

export const isoDate = (d: Date) => d.toISOString().slice(0, 10);
export const dateOnly = (s: string) => new Date(`${s}T00:00:00Z`);

/** True only for a real calendar day (rejects 2025-02-30). */
export function isRealDate(s: string): boolean {
  return DATE_RE.test(s) && isoDate(dateOnly(s)) === s;
}

export function localToday(timezone: string, now = new Date()): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(now);
  } catch {
    return new Intl.DateTimeFormat('en-CA', { timeZone: DEFAULT_TZ }).format(now);
  }
}

export function addDays(s: string, days: number): string {
  const d = dateOnly(s);
  d.setUTCDate(d.getUTCDate() + days);
  return isoDate(d);
}

export function daysBetween(from: string, to: string): number {
  return Math.round((dateOnly(to).getTime() - dateOnly(from).getTime()) / 86_400_000);
}

/** Inclusive local-date range for reports and exports (BR-45/BR-46). */
export function parseRange(from: string, to: string, maxDays: number): { from: string; to: string } {
  if (!isRealDate(from) || !isRealDate(to)) throw Errors.rule('DATE_INVALID', 'Choose valid dates');
  if (to < from) throw Errors.rule('RANGE_INVALID', 'The end date must be on or after the start date');
  if (daysBetween(from, to) + 1 > maxDays) throw Errors.rule('RANGE_TOO_LONG', `Choose a range of at most ${maxDays} days`);
  return { from, to };
}
