import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import type { AuthContext } from '../../common/auth/auth.types.js';

@Injectable()
export class AuthService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * BR-01: create or restore exactly one account for a verified Firebase UID.
   * Idempotent: retries never create a second user. Email is profile metadata.
   */
  async bootstrap(auth: AuthContext, displayName?: string) {
    const { token, firebaseProject } = auth;
    const provider = token.firebase.sign_in_provider;
    const providerSubject =
      (token.firebase.identities?.[provider] as string[] | undefined)?.[0] ?? token.uid;
    const name = (displayName ?? (token.name as string | undefined) ?? '').trim();

    const user = await this.prisma.$transaction(async (tx) => {
      let existing = await tx.user.findUnique({
        where: { firebaseProject_firebaseUid: { firebaseProject, firebaseUid: token.uid } },
      });
      if (!existing) {
        if (!name) throw new BadRequestException({ code: 'DISPLAY_NAME_REQUIRED' });
        existing = await tx.user.create({
          data: {
            firebaseProject,
            firebaseUid: token.uid,
            displayName: name.slice(0, 80),
            email: token.email_verified ? token.email : null,
            preferences: { create: {} },
            syncState: { create: {} },
          },
        });
      }
      await tx.identity.upsert({
        where: { firebaseProject_provider_providerSubject: { firebaseProject, provider, providerSubject } },
        create: { userId: existing.id, firebaseProject, firebaseUid: token.uid, provider, providerSubject },
        update: {},
      });
      if (auth.deviceId) {
        const session = await tx.session.findFirst({
          where: { userId: existing.id, deviceId: auth.deviceId, revokedAt: null },
        });
        if (session) {
          await tx.session.update({ where: { id: session.id }, data: { lastSeenAt: new Date() } });
        } else {
          await tx.session.create({ data: { userId: existing.id, deviceId: auth.deviceId } });
        }
      }
      return existing;
    });

    return this.me(user.id);
  }

  async me(userId: string) {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      include: { preferences: true },
    });
    return {
      id: user.id,
      displayName: user.displayName,
      email: user.email,
      upiId: user.upiId,
      status: user.status,
      profileComplete: user.displayName.trim().length > 0,
      preferences: user.preferences && {
        timezone: user.preferences.timezone,
        locale: user.preferences.locale,
        pushEnabled: user.preferences.pushEnabled,
        remindersEnabled: user.preferences.remindersEnabled,
      },
    };
  }

  async updateProfile(userId: string, data: { displayName?: string; upiId?: string | null }) {
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        displayName: data.displayName?.trim(),
        upiId: data.upiId === undefined ? undefined : data.upiId,
        updatedAt: new Date(),
      },
    });
    return this.me(userId);
  }
}
