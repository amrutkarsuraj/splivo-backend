import type { Prisma, PrismaClient } from '@prisma/client';
import { Errors } from '../http/errors.js';

/**
 * Operational switches (A07). Kill switches pause a running feature when
 * something goes wrong. Deferred flags name features that are out of MVP scope
 * (Business Rules v2): they are listed but locked off, so no one can enable
 * deferred functionality from the console. A flag with no row is off.
 */
export const KILL_SWITCHES = {
  pause_push: 'Stop sending push notifications (the in-app inbox still fills)',
  pause_exports: 'Stop accepting and building CSV exports',
  pause_reminders: 'Stop payment reminders',
  pause_recurring: 'Stop generating recurring drafts',
} as const;

export const DEFERRED_FLAGS = {
  guest_web_view: 'Guest web view (deferred)',
  receipt_ocr: 'Receipt OCR (deferred)',
  bank_verification: 'Bank payment verification (deferred)',
  wallet: 'Wallet / payments (deferred)',
} as const;

export type KillSwitch = keyof typeof KILL_SWITCHES;
export type FlagCode = KillSwitch | keyof typeof DEFERRED_FLAGS;

export const isKillSwitch = (code: string): code is KillSwitch => code in KILL_SWITCHES;
export const isDeferred = (code: string) => code in DEFERRED_FLAGS;

type Db = Pick<PrismaClient, 'featureFlag'> | Prisma.TransactionClient;

export async function flagOn(db: Db, code: FlagCode): Promise<boolean> {
  if (isDeferred(code)) return false;
  const f = await db.featureFlag.findUnique({ where: { code }, select: { enabled: true } });
  return f?.enabled ?? false;
}

/** Throws 503 FEATURE_PAUSED when an operator has paused the feature. */
export async function assertNotPaused(db: Db, code: KillSwitch, message: string): Promise<void> {
  if (await flagOn(db, code)) throw Errors.paused(message);
}
