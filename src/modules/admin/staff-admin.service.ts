import { Injectable } from '@nestjs/common';
import type { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { Errors, isUniqueViolation } from '../../common/http/errors.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import type { Tx } from '../../common/scope/scope.helpers.js';
import { hashPassword, newTemporaryPassword } from './staff-crypto.js';
import { staffAudit, type StaffContext } from './staff-guard.js';

/**
 * Creates a staff account with a one-time temporary password. TOTP is enrolled
 * at first sign-in. Used by POST /admin/staff and by the staff:create CLI.
 */
export async function createStaffAccount(
  tx: Tx | PrismaClient,
  email: string,
  roleCodes: string[],
): Promise<{ staffId: string; temporaryPassword: string }> {
  const roles = await tx.adminRole.findMany({ where: { code: { in: roleCodes } } });
  if (roles.length !== new Set(roleCodes).size) throw Errors.rule('ROLE_UNKNOWN', 'One of those roles does not exist');
  const temporaryPassword = newTemporaryPassword();
  const passwordHash = await hashPassword(temporaryPassword);
  try {
    const staff = await tx.staff.create({
      data: {
        providerSubject: `local:${randomUUID()}`,
        email: email.trim().toLowerCase(),
        credentials: { create: { passwordHash, mustChangePassword: true } },
        roles: { create: roles.map((r) => ({ roleId: r.id })) },
      },
    });
    return { staffId: staff.id, temporaryPassword };
  } catch (e) {
    if (isUniqueViolation(e) || String(e).includes('staff_email_uq')) {
      throw Errors.conflict('STAFF_EXISTS', 'A staff account with that email already exists');
    }
    throw e;
  }
}

/** A07 staff management. Nobody can change their own access. */
@Injectable()
export class StaffAdminService {
  constructor(private readonly prisma: PrismaService) {}

  roles() {
    return this.prisma.adminRole
      .findMany({ orderBy: { code: 'asc' } })
      .then((rs) => rs.map((r) => ({ code: r.code, permissions: r.permissions as string[] })));
  }

  async list() {
    const staff = await this.prisma.staff.findMany({
      orderBy: { createdAt: 'asc' },
      include: {
        credentials: { select: { totpConfirmedAt: true, lockedUntil: true, mustChangePassword: true } },
        roles: { include: { role: true } },
        sessions: { where: { stage: 'ACTIVE' }, orderBy: { createdAt: 'desc' }, take: 1, select: { createdAt: true } },
      },
    });
    const now = new Date();
    return staff.map((s) => ({
      id: s.id,
      email: s.email,
      status: s.status,
      roles: s.roles.map((r) => r.role.code),
      mfaEnrolled: !!s.credentials?.totpConfirmedAt,
      mustChangePassword: s.credentials?.mustChangePassword ?? false,
      locked: !!s.credentials?.lockedUntil && s.credentials.lockedUntil > now,
      lastSignInAt: s.sessions[0]?.createdAt ?? null,
      createdAt: s.createdAt,
    }));
  }

  async create(actor: StaffContext, email: string, roleCodes: string[], reason: string) {
    return this.prisma.$transaction(async (tx) => {
      const created = await createStaffAccount(tx, email, roleCodes);
      await staffAudit(tx, actor, {
        action: 'STAFF_CREATED',
        targetType: 'staff',
        targetId: created.staffId,
        reason,
        metadata: { roles: roleCodes },
      });
      return { id: created.staffId, temporaryPassword: created.temporaryPassword };
    });
  }

  async setRoles(actor: StaffContext, staffId: string, roleCodes: string[], reason: string) {
    this.notSelf(actor, staffId);
    return this.prisma.$transaction(async (tx) => {
      await this.target(tx, staffId);
      const roles = await tx.adminRole.findMany({ where: { code: { in: roleCodes } } });
      if (roles.length !== new Set(roleCodes).size) throw Errors.rule('ROLE_UNKNOWN', 'One of those roles does not exist');
      const before = await tx.staffRole.findMany({ where: { staffId }, include: { role: true } });
      await tx.staffRole.deleteMany({ where: { staffId } });
      if (roles.length) await tx.staffRole.createMany({ data: roles.map((r) => ({ staffId, roleId: r.id })) });
      await this.keepAnAdmin(tx);
      await staffAudit(tx, actor, {
        action: 'STAFF_ROLES_CHANGED',
        targetType: 'staff',
        targetId: staffId,
        reason,
        metadata: { from: before.map((r) => r.role.code), to: roleCodes },
      });
      return { ok: true };
    });
  }

  async setStatus(actor: StaffContext, staffId: string, status: 'ACTIVE' | 'DISABLED', reason: string) {
    this.notSelf(actor, staffId);
    return this.prisma.$transaction(async (tx) => {
      const s = await this.target(tx, staffId);
      if (s.status === status) return { ok: true };
      await tx.staff.update({ where: { id: staffId }, data: { status } });
      if (status === 'DISABLED') {
        await tx.staffSession.updateMany({ where: { staffId, revokedAt: null }, data: { revokedAt: new Date() } });
        await this.keepAnAdmin(tx);
      }
      await staffAudit(tx, actor, {
        action: status === 'DISABLED' ? 'STAFF_DISABLED' : 'STAFF_ENABLED',
        targetType: 'staff',
        targetId: staffId,
        reason,
      });
      return { ok: true };
    });
  }

  /** Compromised session or lost device: sign out everywhere. */
  async revokeSessions(actor: StaffContext, staffId: string, reason: string) {
    return this.prisma.$transaction(async (tx) => {
      await this.target(tx, staffId);
      const { count } = await tx.staffSession.updateMany({
        where: { staffId, revokedAt: null, ...(staffId === actor.staffId ? { id: { not: actor.sessionId } } : {}) },
        data: { revokedAt: new Date() },
      });
      await staffAudit(tx, actor, { action: 'STAFF_SESSIONS_REVOKED', targetType: 'staff', targetId: staffId, reason, metadata: { count } });
      return { revoked: count };
    });
  }

  /** Lost authenticator: new temporary password, MFA re-enrolled at next sign-in. */
  async resetCredentials(actor: StaffContext, staffId: string, reason: string) {
    this.notSelf(actor, staffId);
    const temporaryPassword = newTemporaryPassword();
    const passwordHash = await hashPassword(temporaryPassword);
    return this.prisma.$transaction(async (tx) => {
      await this.target(tx, staffId);
      await tx.staffCredential.update({
        where: { staffId },
        data: {
          passwordHash,
          mustChangePassword: true,
          totpSecret: null,
          totpConfirmedAt: null,
          totpLastStep: null,
          recoveryCodeHashes: [],
          failedAttempts: 0,
          lockedUntil: null,
          updatedAt: new Date(),
        },
      });
      await tx.staffSession.updateMany({ where: { staffId, revokedAt: null }, data: { revokedAt: new Date() } });
      await staffAudit(tx, actor, { action: 'STAFF_CREDENTIALS_RESET', targetType: 'staff', targetId: staffId, reason });
      return { temporaryPassword };
    });
  }

  private notSelf(actor: StaffContext, staffId: string) {
    if (actor.staffId === staffId) throw Errors.forbidden('SELF_CHANGE', 'Ask another administrator to change your own access');
  }

  private async target(tx: Tx, staffId: string) {
    const s = await tx.staff.findUnique({ where: { id: staffId } });
    if (!s) throw Errors.notFound('STAFF_NOT_FOUND');
    return s;
  }

  /** Never leave the console without an active staff member who can manage staff. */
  private async keepAnAdmin(tx: Tx) {
    const [{ n }] = await tx.$queryRaw<{ n: number }[]>`
      SELECT count(DISTINCT s.id)::int AS n FROM staff s
      JOIN staff_roles sr ON sr.staff_id = s.id JOIN admin_roles r ON r.id = sr.role_id
      WHERE s.status = 'ACTIVE' AND r.permissions ? 'staff.manage'`;
    if (n < 1) throw Errors.rule('LAST_ADMIN', 'At least one active administrator must remain');
  }
}
