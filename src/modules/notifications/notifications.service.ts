import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { SecretBox, hashToken } from '../../common/crypto/secret-box.js';
import { Errors } from '../../common/http/errors.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import type { UpdatePreferencesDto } from './notifications.dto.js';

/** What the worker stores in notifications.payload (already rendered, no amounts). */
export interface NotificationPayload {
  title: string;
  body: string;
  /** In-app route; the app re-fetches and re-authorises the target (BR-47). */
  route: string;
  scopeId?: string | null;
  targetType?: string;
  targetId?: string;
}

const hhmm = (d: Date | null) => (d ? d.toISOString().slice(11, 16) : null);
const toTime = (s: string | null | undefined) => (s == null ? s : new Date(`1970-01-01T${s}:00.000Z`));

/** M41 inbox, M44 preferences, and push device registration. The inbox is authoritative; push is best effort. */
@Injectable()
export class NotificationsService {
  private readonly box = SecretBox.fromEnv(process.env);

  constructor(private readonly prisma: PrismaService) {}

  /** One active token per session; re-registering rotates it (TDD §8). */
  async registerDevice(userId: string, deviceId: string | null, token: string, platform: 'ANDROID' | 'IOS') {
    if (!deviceId) throw Errors.badRequest('DEVICE_ID_REQUIRED', 'Send the X-Device-Id header');
    return this.prisma.$transaction(async (tx) => {
      const session =
        (await tx.session.findFirst({ where: { userId, deviceId, revokedAt: null }, orderBy: { createdAt: 'desc' } })) ??
        (await tx.session.create({ data: { userId, deviceId } }));
      const tokenHash = hashToken(token);
      await tx.deviceToken.updateMany({
        where: { sessionId: session.id, tokenHash: { not: tokenHash }, disabledAt: null },
        data: { disabledAt: new Date() },
      });
      const row = await tx.deviceToken.upsert({
        where: { tokenHash },
        create: { userId, sessionId: session.id, tokenCiphertext: this.box.seal(token), tokenHash, platform },
        // A token moving to another account (shared phone) follows the newest sign-in.
        update: { userId, sessionId: session.id, tokenCiphertext: this.box.seal(token), platform, disabledAt: null, updatedAt: new Date() },
      });
      return { deviceTokenId: row.id, platform: row.platform };
    });
  }

  /** Sign-out: stop pushing to this device. */
  async unregisterDevice(userId: string, deviceId: string | null) {
    if (!deviceId) return { disabled: 0 };
    const sessions = await this.prisma.session.findMany({ where: { userId, deviceId }, select: { id: true } });
    const r = await this.prisma.deviceToken.updateMany({
      where: { userId, sessionId: { in: sessions.map((s) => s.id) }, disabledAt: null },
      data: { disabledAt: new Date() },
    });
    return { disabled: r.count };
  }

  async list(userId: string, cursor?: string, limit = 30) {
    const after = decodeCursor(cursor);
    const where: Prisma.NotificationWhereInput = { userId };
    if (after) where.OR = [{ createdAt: { lt: after.at } }, { createdAt: after.at, id: { lt: after.id } }];
    const rows = await this.prisma.notification.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    const unreadCount = await this.prisma.notification.count({ where: { userId, readAt: null } });
    return {
      items: page.map((n) => ({ notificationId: n.id, kind: n.kind, ...(n.payload as unknown as NotificationPayload), readAt: n.readAt, createdAt: n.createdAt })),
      unreadCount,
      nextCursor: rows.length > limit && last ? encodeCursor(last) : null,
    };
  }

  async unreadCount(userId: string) {
    return { unreadCount: await this.prisma.notification.count({ where: { userId, readAt: null } }) };
  }

  async markRead(userId: string, notificationId: string) {
    const r = await this.prisma.notification.updateMany({
      where: { id: notificationId, userId, readAt: null },
      data: { readAt: new Date() },
    });
    if (r.count === 0 && !(await this.prisma.notification.findFirst({ where: { id: notificationId, userId } }))) {
      throw Errors.notFound('NOTIFICATION_NOT_FOUND');
    }
    return this.unreadCount(userId);
  }

  async markAllRead(userId: string) {
    await this.prisma.notification.updateMany({ where: { userId, readAt: null }, data: { readAt: new Date() } });
    return this.unreadCount(userId);
  }

  async preferences(userId: string) {
    const p = await this.prisma.preference.upsert({ where: { userId }, create: { userId }, update: {} });
    return {
      timezone: p.timezone, locale: p.locale, pushEnabled: p.pushEnabled, remindersEnabled: p.remindersEnabled,
      quietStart: hhmm(p.quietStart), quietEnd: hhmm(p.quietEnd),
    };
  }

  async updatePreferences(userId: string, dto: UpdatePreferencesDto) {
    if ((dto.quietStart === undefined) !== (dto.quietEnd === undefined) || (dto.quietStart === null) !== (dto.quietEnd === null)) {
      throw Errors.badRequest('QUIET_HOURS_INCOMPLETE', 'Set both quiet-hours times, or turn quiet hours off');
    }
    if (dto.timezone !== undefined && !isTimeZone(dto.timezone)) throw Errors.badRequest('TIMEZONE_INVALID');
    const data = {
      pushEnabled: dto.pushEnabled, remindersEnabled: dto.remindersEnabled, timezone: dto.timezone,
      quietStart: toTime(dto.quietStart), quietEnd: toTime(dto.quietEnd), updatedAt: new Date(),
    };
    await this.prisma.preference.upsert({ where: { userId }, create: { userId, ...data }, update: data });
    return this.preferences(userId);
  }
}

function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function encodeCursor(n: { id: string; createdAt: Date }) {
  return Buffer.from(JSON.stringify({ at: n.createdAt.toISOString(), id: n.id })).toString('base64url');
}

function decodeCursor(s?: string): { at: Date; id: string } | null {
  if (!s) return null;
  try {
    const v = JSON.parse(Buffer.from(s, 'base64url').toString()) as { at: string; id: string };
    const at = new Date(v.at);
    if (!Number.isNaN(at.getTime()) && /^[0-9a-f-]{36}$/.test(v.id)) return { at, id: v.id };
  } catch {
    /* fall through */
  }
  throw Errors.badRequest('CURSOR_INVALID');
}
