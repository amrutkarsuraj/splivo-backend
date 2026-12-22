import { Injectable } from '@nestjs/common';
import type { StaffCredential } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { SecretBox } from '../../common/crypto/secret-box.js';
import { Errors } from '../../common/http/errors.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import {
  DUMMY_HASH,
  hashPassword,
  hashRecovery,
  hashSessionToken,
  newRecoveryCodes,
  newSessionToken,
  newTotpSecret,
  otpauthUrl,
  passwordProblem,
  verifyPassword,
  verifyTotp,
} from './staff-crypto.js';
import { SESSION, staffAudit, type StaffContext } from './staff-guard.js';

const minutes = (n: number) => new Date(Date.now() + n * 60_000);

/**
 * A01 sign-in: email + password → MFA_PENDING session (10 min) → TOTP or a
 * recovery code → ACTIVE session (12 h, 30 min idle) with a new token. First
 * sign-in enrols TOTP and must change the temporary password. Five failures
 * lock the account for 15 minutes. Sessions are server-side and revocable.
 */
@Injectable()
export class StaffAuthService {
  private readonly box = SecretBox.fromEnv(process.env, 'STAFF_TOTP_KEY');

  constructor(private readonly prisma: PrismaService) {}

  async login(email: string, password: string, userAgent: string | undefined) {
    const staff = await this.prisma.staff.findFirst({
      where: { email: { equals: email.trim(), mode: 'insensitive' } },
      include: { credentials: true },
    });
    const creds = staff?.credentials;
    if (!staff || !creds) {
      await verifyPassword(password, DUMMY_HASH);
      throw Errors.unauthorized('INVALID_CREDENTIALS', 'Email or password is incorrect');
    }
    this.assertNotLocked(creds);
    const ok = await verifyPassword(password, creds.passwordHash);
    if (!ok || staff.status !== 'ACTIVE') {
      if (!ok) await this.recordFailure(staff.id, 'password');
      throw Errors.unauthorized('INVALID_CREDENTIALS', 'Email or password is incorrect');
    }

    const token = newSessionToken();
    await this.prisma.$transaction(async (tx) => {
      await tx.staffCredential.update({ where: { staffId: staff.id }, data: { failedAttempts: 0, lockedUntil: null } });
      await tx.staffSession.create({
        data: {
          staffId: staff.id,
          tokenHash: hashSessionToken(token),
          stage: 'MFA_PENDING',
          expiresAt: minutes(SESSION.pendingMinutes),
          userAgent: userAgent?.slice(0, 200),
        },
      });
    });
    return { token, stage: 'MFA_PENDING' as const, mfaEnrolled: !!creds.totpConfirmedAt };
  }

  /** First sign-in only: a new secret to scan. Replaces any unconfirmed one. */
  async mfaSetup(staff: StaffContext) {
    const creds = await this.creds(staff.staffId);
    if (creds.totpConfirmedAt) throw Errors.conflict('MFA_ALREADY_ENROLLED', 'Two-step verification is already set up');
    const secret = newTotpSecret();
    await this.prisma.staffCredential.update({
      where: { staffId: staff.staffId },
      data: { totpSecret: this.box.seal(secret), totpLastStep: null, updatedAt: new Date() },
    });
    return { secret, otpauthUrl: otpauthUrl(secret, staff.email) };
  }

  /**
   * Completes sign-in. On first enrolment returns the recovery codes, once.
   * The pre-MFA token is replaced, so it cannot be reused after promotion.
   */
  async mfaVerify(staff: StaffContext, input: { code?: string; recoveryCode?: string }) {
    const creds = await this.creds(staff.staffId);
    this.assertNotLocked(creds);
    const enrolling = !creds.totpConfirmedAt;
    if (enrolling && !creds.totpSecret) throw Errors.rule('MFA_SETUP_REQUIRED', 'Set up your authenticator app first');
    if (enrolling && input.recoveryCode) throw Errors.rule('MFA_SETUP_REQUIRED', 'Use a code from your authenticator app');

    const check = this.checkSecondFactor(creds, input);
    if (!check) {
      await this.recordFailure(staff.staffId, 'mfa');
      throw Errors.unauthorized('MFA_INVALID', 'That code did not work');
    }

    const recoveryCodes = enrolling ? newRecoveryCodes() : undefined;
    const token = newSessionToken();
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.staffCredential.update({
        where: { staffId: staff.staffId },
        data: {
          failedAttempts: 0,
          lockedUntil: null,
          updatedAt: now,
          ...(check.step !== undefined ? { totpLastStep: BigInt(check.step) } : {}),
          ...(check.remaining ? { recoveryCodeHashes: check.remaining } : {}),
          ...(enrolling ? { totpConfirmedAt: now, recoveryCodeHashes: recoveryCodes!.map(hashRecovery) } : {}),
        },
      });
      await tx.staffSession.update({
        where: { id: staff.sessionId },
        data: { stage: 'ACTIVE', mfaAt: now, lastSeenAt: now, tokenHash: hashSessionToken(token), expiresAt: new Date(now.getTime() + SESSION.activeHours * 3_600_000) },
      });
      await staffAudit(tx, staff, {
        action: enrolling ? 'STAFF_MFA_ENROLLED' : check.remaining ? 'STAFF_SIGNED_IN_RECOVERY_CODE' : 'STAFF_SIGNED_IN',
        targetType: 'staff',
        targetId: staff.staffId,
        metadata: { sessionId: staff.sessionId },
      });
    });
    return { token, mustChangePassword: creds.mustChangePassword, recoveryCodes };
  }

  /** Re-confirms MFA for privileged actions (valid for 15 minutes). */
  async stepUp(staff: StaffContext, input: { code?: string; recoveryCode?: string }) {
    const creds = await this.creds(staff.staffId);
    this.assertNotLocked(creds);
    const check = this.checkSecondFactor(creds, input);
    if (!check) {
      await this.recordFailure(staff.staffId, 'mfa');
      throw Errors.unauthorized('MFA_INVALID', 'That code did not work');
    }
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.staffCredential.update({
        where: { staffId: staff.staffId },
        data: {
          failedAttempts: 0,
          ...(check.step !== undefined ? { totpLastStep: BigInt(check.step) } : {}),
          ...(check.remaining ? { recoveryCodeHashes: check.remaining } : {}),
        },
      });
      await tx.staffSession.update({ where: { id: staff.sessionId }, data: { mfaAt: now } });
    });
    return { mfaFreshUntil: new Date(now.getTime() + SESSION.stepUpMinutes * 60_000).toISOString() };
  }

  async changePassword(staff: StaffContext, current: string, next: string) {
    const creds = await this.creds(staff.staffId);
    if (!(await verifyPassword(current, creds.passwordHash))) {
      await this.recordFailure(staff.staffId, 'password');
      throw Errors.unauthorized('INVALID_CREDENTIALS', 'Your current password is incorrect');
    }
    const problem = passwordProblem(next);
    if (problem) throw Errors.rule('PASSWORD_WEAK', problem);
    if (current === next) throw Errors.rule('PASSWORD_REUSED', 'Choose a different password');
    const hash = await hashPassword(next);
    await this.prisma.$transaction(async (tx) => {
      await tx.staffCredential.update({
        where: { staffId: staff.staffId },
        data: { passwordHash: hash, mustChangePassword: false, failedAttempts: 0, updatedAt: new Date() },
      });
      // Every other session signs out; this one carries on.
      await tx.staffSession.updateMany({
        where: { staffId: staff.staffId, revokedAt: null, id: { not: staff.sessionId } },
        data: { revokedAt: new Date() },
      });
      await staffAudit(tx, staff, { action: 'STAFF_PASSWORD_CHANGED', targetType: 'staff', targetId: staff.staffId });
    });
    return { ok: true };
  }

  async regenerateRecoveryCodes(staff: StaffContext) {
    const codes = newRecoveryCodes();
    await this.prisma.$transaction(async (tx) => {
      await tx.staffCredential.update({ where: { staffId: staff.staffId }, data: { recoveryCodeHashes: codes.map(hashRecovery) } });
      await staffAudit(tx, staff, { action: 'STAFF_RECOVERY_CODES_REGENERATED', targetType: 'staff', targetId: staff.staffId });
    });
    return { recoveryCodes: codes };
  }

  async logout(staff: StaffContext) {
    await this.prisma.staffSession.update({ where: { id: staff.sessionId }, data: { revokedAt: new Date() } });
    return { ok: true };
  }

  async me(staff: StaffContext) {
    const creds = await this.creds(staff.staffId);
    return {
      id: staff.staffId,
      email: staff.email,
      stage: staff.stage,
      roles: staff.roles,
      permissions: [...staff.permissions].sort(),
      mustChangePassword: staff.mustChangePassword,
      mfaEnrolled: staff.totpEnrolled,
      mfaFreshUntil: staff.mfaAt ? new Date(staff.mfaAt.getTime() + SESSION.stepUpMinutes * 60_000).toISOString() : null,
      recoveryCodesLeft: creds.recoveryCodeHashes.length,
    };
  }

  // ---- helpers ----

  private async creds(staffId: string) {
    return this.prisma.staffCredential.findUniqueOrThrow({ where: { staffId } });
  }

  private assertNotLocked(creds: StaffCredential) {
    if (creds.lockedUntil && creds.lockedUntil > new Date()) {
      throw Errors.tooMany('ACCOUNT_LOCKED', 'Too many attempts. Try again in a few minutes.');
    }
  }

  /** Returns the matched TOTP step, or the recovery-code list without the used code. */
  private checkSecondFactor(creds: StaffCredential, input: { code?: string; recoveryCode?: string }) {
    if (input.code && creds.totpSecret) {
      const step = verifyTotp(this.box.open(creds.totpSecret), input.code.trim(), new Date(), creds.totpLastStep);
      return step === null ? null : { step, remaining: undefined };
    }
    if (input.recoveryCode && creds.totpConfirmedAt) {
      const h = hashRecovery(input.recoveryCode);
      if (!creds.recoveryCodeHashes.includes(h)) return null;
      return { step: undefined, remaining: creds.recoveryCodeHashes.filter((x) => x !== h) };
    }
    return null;
  }

  private async recordFailure(staffId: string, kind: 'password' | 'mfa') {
    await this.prisma.$transaction(async (tx) => {
      const c = await tx.staffCredential.update({ where: { staffId }, data: { failedAttempts: { increment: 1 } } });
      const locked = c.failedAttempts >= SESSION.maxFailures;
      if (locked) {
        await tx.staffCredential.update({ where: { staffId }, data: { failedAttempts: 0, lockedUntil: minutes(SESSION.lockMinutes) } });
      }
      await staffAudit(tx, { staffId, requestId: randomUUID() }, {
        action: locked ? 'STAFF_LOCKED_OUT' : 'STAFF_SIGN_IN_FAILED',
        targetType: 'staff',
        targetId: staffId,
        metadata: { kind },
      });
    });
  }
}
