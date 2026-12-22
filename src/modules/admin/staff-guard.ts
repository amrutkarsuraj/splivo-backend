import { applyDecorators, CanActivate, createParamDecorator, ExecutionContext, Injectable, SetMetadata, UseGuards } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Prisma } from '@prisma/client';
import type { Request } from 'express';
import { randomUUID } from 'node:crypto';
import { Public } from '../../common/auth/decorators.js';
import { Errors } from '../../common/http/errors.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import type { Tx } from '../../common/scope/scope.helpers.js';
import { hashSessionToken } from './staff-crypto.js';

/** Staff realm (A01): separate from consumer Firebase identities, never mixed. */
export const PERMISSIONS = [
  'dashboard.read',
  'users.read',
  'users.suspend',
  'groups.read',
  'groups.case_view',
  'groups.freeze',
  'tickets.read',
  'tickets.write',
  'disputes.resolve',
  'account_requests.manage',
  'jobs.read',
  'jobs.retry',
  'flags.read',
  'flags.write',
  'staff.manage',
  'audit.read',
  'audit.export',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

export const SESSION = {
  pendingMinutes: 10,
  activeHours: 12,
  idleMinutes: 30,
  stepUpMinutes: 15,
  maxFailures: 5,
  lockMinutes: 15,
};

export interface StaffContext {
  staffId: string;
  email: string;
  sessionId: string;
  stage: 'MFA_PENDING' | 'ACTIVE';
  mfaAt: Date | null;
  mustChangePassword: boolean;
  totpEnrolled: boolean;
  roles: string[];
  permissions: Set<string>;
  requestId: string;
}

declare module 'express' {
  interface Request {
    staff?: StaffContext;
  }
}

const STAFF_PERMISSION = 'splivo:staffPermission';
const STAFF_STEP_UP = 'splivo:staffStepUp';
const STAFF_STAGE = 'splivo:staffStage';

/**
 * Every admin controller uses this. `@Public()` only takes the route out of the
 * consumer Firebase guard: the staff guard below then requires a staff session.
 */
export const StaffController = () => applyDecorators(Public(), UseGuards(StaffGuard));

/** Requires a permission from one of the staff member's server-side roles. */
export const Requires = (permission: Permission) => SetMetadata(STAFF_PERMISSION, permission);

/** Privileged change: MFA must have been completed in the last 15 minutes (A07). */
export const StepUp = () => SetMetadata(STAFF_STEP_UP, true);

/**
 * Lets a route run before sign-in is complete: 'MFA_PENDING' for the MFA
 * steps, 'PASSWORD' for routes allowed while a password change is due.
 */
export const AllowStage = (stage: 'MFA_PENDING' | 'PASSWORD') => SetMetadata(STAFF_STAGE, stage);

export const CurrentStaff = createParamDecorator((_: unknown, ctx: ExecutionContext): StaffContext => {
  return ctx.switchToHttp().getRequest<Request>().staff!;
});

@Injectable()
export class StaffGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const targets = [ctx.getHandler(), ctx.getClass()];
    const req = ctx.switchToHttp().getRequest<Request>();
    const [scheme, token] = (req.headers.authorization ?? '').split(' ');
    if (scheme !== 'Staff' || !token) throw Errors.unauthorized('STAFF_AUTH_REQUIRED', 'Sign in to the admin console');

    const now = new Date();
    const session = await this.prisma.staffSession.findUnique({
      where: { tokenHash: hashSessionToken(token) },
      include: { staff: { include: { credentials: true, roles: { include: { role: true } } } } },
    });
    const idleCutoff = new Date(now.getTime() - SESSION.idleMinutes * 60_000);
    if (
      !session ||
      session.revokedAt ||
      session.expiresAt <= now ||
      (session.stage === 'ACTIVE' && session.lastSeenAt < idleCutoff) ||
      session.staff.status !== 'ACTIVE' ||
      !session.staff.credentials
    ) {
      throw Errors.unauthorized('STAFF_SESSION_EXPIRED', 'Your session ended. Sign in again.');
    }

    const allowed = this.reflector.getAllAndOverride<string | undefined>(STAFF_STAGE, targets);
    const creds = session.staff.credentials;
    if (session.stage !== 'ACTIVE' && allowed !== 'MFA_PENDING') {
      throw Errors.unauthorized('MFA_REQUIRED', 'Finish two-step verification first');
    }
    if (session.stage === 'ACTIVE' && creds.mustChangePassword && !allowed) {
      throw Errors.forbidden('PASSWORD_CHANGE_REQUIRED', 'Choose a new password before continuing');
    }

    const roles = session.staff.roles.map((r) => r.role.code);
    const permissions = new Set(session.staff.roles.flatMap((r) => (r.role.permissions as string[] | null) ?? []));
    const needed = this.reflector.getAllAndOverride<Permission | undefined>(STAFF_PERMISSION, targets);
    if (needed && !permissions.has(needed)) throw Errors.forbidden('PERMISSION_REQUIRED', `This needs the ${needed} permission`);

    if (this.reflector.getAllAndOverride<boolean>(STAFF_STEP_UP, targets)) {
      const fresh = session.mfaAt && now.getTime() - session.mfaAt.getTime() <= SESSION.stepUpMinutes * 60_000;
      if (!fresh) throw Errors.forbidden('STEP_UP_REQUIRED', 'Confirm with your authenticator code to continue');
    }

    // Sliding idle timeout, written at most once a minute.
    if (now.getTime() - session.lastSeenAt.getTime() > 60_000) {
      await this.prisma.staffSession.update({ where: { id: session.id }, data: { lastSeenAt: now } });
    }

    req.staff = {
      staffId: session.staffId,
      email: session.staff.email,
      sessionId: session.id,
      stage: session.stage as StaffContext['stage'],
      mfaAt: session.mfaAt,
      mustChangePassword: creds.mustChangePassword,
      totpEnrolled: !!creds.totpConfirmedAt,
      roles,
      permissions,
      requestId: req.requestId ?? randomUUID(),
    };
    return true;
  }
}

/** Staff audit entry (append-only; a reason is mandatory for privileged actions). */
export function staffAudit(
  tx: Tx,
  staff: { staffId: string; requestId: string },
  entry: { action: string; targetType: string; targetId?: string | null; reason?: string; metadata?: Prisma.InputJsonObject },
) {
  return tx.auditEntry.create({
    data: {
      staffId: staff.staffId,
      action: entry.action,
      targetType: entry.targetType,
      targetId: entry.targetId ?? undefined,
      requestId: staff.requestId,
      reason: entry.reason,
      metadata: entry.metadata ?? {},
    },
  });
}
