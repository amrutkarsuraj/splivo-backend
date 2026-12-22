import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { PrismaService } from '../prisma/prisma.service.js';
import { ALLOW_UNREGISTERED, IS_PUBLIC } from './decorators.js';
import { FirebaseService } from './firebase.service.js';

/**
 * Global consumer guard (TDD §4). Never trusts a client-supplied identity or
 * email: the bearer Firebase ID token is the only proof. Maps the verified UID
 * to the internal user and rejects suspended or anonymized accounts.
 */
@Injectable()
export class FirebaseAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly firebase: FirebaseService,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const targets = [ctx.getHandler(), ctx.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, targets)) return true;

    const req = ctx.switchToHttp().getRequest<Request>();
    const header = req.headers.authorization ?? '';
    const [scheme, token] = header.split(' ');
    if (scheme !== 'Bearer' || !token) throw new UnauthorizedException({ code: 'AUTH_REQUIRED' });

    let decoded;
    try {
      decoded = await this.firebase.verifyIdToken(token);
    } catch {
      throw new UnauthorizedException({ code: 'AUTH_INVALID' });
    }

    const user = await this.prisma.user.findUnique({
      where: {
        firebaseProject_firebaseUid: { firebaseProject: this.firebase.projectId, firebaseUid: decoded.uid },
      },
      select: { id: true, status: true },
    });

    if (user && user.status !== 'ACTIVE' && user.status !== 'DELETION_PENDING') {
      throw new ForbiddenException({ code: 'ACCOUNT_DISABLED' });
    }
    const allowUnregistered = this.reflector.getAllAndOverride<boolean>(ALLOW_UNREGISTERED, targets);
    if (!user && !allowUnregistered) throw new ForbiddenException({ code: 'NOT_REGISTERED' });

    const deviceId = req.header('x-device-id');
    // M45: a device signed out from another device (or by suspension) stays
    // out until it signs in again, even though its Firebase token is valid.
    if (user && deviceId) {
      const latest = await this.prisma.session.findFirst({
        where: { userId: user.id, deviceId },
        orderBy: { createdAt: 'desc' },
        select: { revokedAt: true },
      });
      // auth_time has whole-second precision, so compare in seconds.
      if (latest?.revokedAt && decoded.auth_time < Math.floor(latest.revokedAt.getTime() / 1000)) {
        throw new UnauthorizedException({ code: 'SESSION_REVOKED', message: 'This device was signed out. Sign in again.' });
      }
    }
    req.auth = {
      token: decoded,
      firebaseProject: this.firebase.projectId,
      userId: user?.id ?? null,
      deviceId: deviceId && deviceId.length <= 128 ? deviceId : null,
    };
    return true;
  }
}
