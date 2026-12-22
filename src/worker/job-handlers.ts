import { Inject, Injectable, Logger } from '@nestjs/common';
import { SecretBox } from '../common/crypto/secret-box.js';
import { flagOn, type KillSwitch } from '../common/flags/flags.js';
import { PrismaService } from '../common/prisma/prisma.service.js';
import { OBJECT_STORAGE, type ObjectStorage } from '../common/storage/object-storage.js';
import { generateDueDrafts } from '../modules/recurring/occurrence-generator.js';
import { buildExport } from '../modules/reports/export-builder.js';
import { ageClaims } from '../modules/settlements/claim-reservations.js';
import type { NotificationPayload } from '../modules/notifications/notifications.service.js';
import { PUSH_SENDER, type PushSender } from './push-sender.js';

/** Local "HH:MM" for a timezone, 24-hour. */
export function localHHMM(now: Date, timezone: string): string {
  return new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: timezone }).format(now);
}

/** BR-47 quiet hours; a window may wrap past midnight (22:00 → 07:00). */
export function inQuietHours(now: Date, timezone: string, start: Date | null, end: Date | null): boolean {
  if (!start || !end) return false;
  const s = start.toISOString().slice(11, 16);
  const e = end.toISOString().slice(11, 16);
  const t = localHHMM(now, timezone);
  return s <= e ? t >= s && t < e : t >= s || t < e;
}

@Injectable()
export class JobHandlers {
  private readonly logger = new Logger(JobHandlers.name);
  private readonly box = SecretBox.fromEnv(process.env);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(PUSH_SENDER) private readonly push: PushSender,
    @Inject(OBJECT_STORAGE) private readonly storage: ObjectStorage,
  ) {}

  run(kind: string, payload: Record<string, unknown>): Promise<unknown> {
    switch (kind) {
      case 'PUSH_SEND':
        return this.pushSend(payload.notificationId as string);
      case 'ATTACHMENT_CLEANUP':
        return this.cleanupAttachments();
      case 'CLAIM_AGING':
        return ageClaims(this.prisma);
      case 'RECURRING_GENERATE':
        return this.unlessPaused('pause_recurring', () => generateDueDrafts(this.prisma));
      case 'EXPORT_CSV':
        return this.exportCsv(payload.exportId as string);
      default:
        throw new Error(`Unknown job kind ${kind}`);
    }
  }

  /** A paused feature skips this run; the next scheduled run picks up what is due (drafts are unique per date). */
  private async unlessPaused<T>(flag: KillSwitch, run: () => Promise<T>): Promise<T | undefined> {
    if (await flagOn(this.prisma, flag)) {
      this.logger.warn(`Skipped: ${flag} is on`);
      return undefined;
    }
    return run();
  }

  /** While exports are paused the job waits (it is retried with backoff, and expires after an hour). */
  private async exportCsv(exportId: string) {
    if (await flagOn(this.prisma, 'pause_exports')) throw new Error('Exports are paused');
    return buildExport(this.prisma, this.storage, exportId);
  }

  /**
   * Best effort and possibly duplicated (the app dedupes by notificationId).
   * Respects opt-out and quiet hours: the inbox entry stays either way.
   * Permanent FCM errors disable the token; transient ones retry the job,
   * skipping devices already delivered to.
   */
  async pushSend(notificationId: string) {
    const n = await this.prisma.notification.findUnique({ where: { id: notificationId }, include: { user: { include: { preferences: true } } } });
    if (!n || n.readAt) return;
    // Kill switch: the inbox entry stays, the push is dropped (no backlog storm when resumed).
    if (await flagOn(this.prisma, 'pause_push')) return;
    const pref = n.user.preferences;
    if (pref && !pref.pushEnabled) return;
    if (n.kind === 'PAYMENT_REMINDER' && pref && !pref.remindersEnabled) return;
    if (pref && inQuietHours(new Date(), pref.timezone, pref.quietStart, pref.quietEnd)) return;

    const tokens = await this.prisma.deviceToken.findMany({
      where: { userId: n.userId, disabledAt: null, session: { revokedAt: null } },
    });
    const p = n.payload as unknown as NotificationPayload;
    let transient = 0;
    for (const t of tokens) {
      const delivery = await this.prisma.pushDelivery.upsert({
        where: { notificationId_deviceTokenId: { notificationId, deviceTokenId: t.id } },
        create: { notificationId, deviceTokenId: t.id },
        update: {},
      });
      if (delivery.status !== 'QUEUED') continue;
      let token: string;
      try {
        token = this.box.open(t.tokenCiphertext);
      } catch {
        await this.prisma.deviceToken.update({ where: { id: t.id }, data: { disabledAt: new Date() } });
        await this.prisma.pushDelivery.update({ where: { id: delivery.id }, data: { status: 'FAILED', lastError: 'undecryptable token' } });
        continue;
      }
      const r = await this.push.send({
        token,
        title: p.title,
        body: p.body,
        data: { notificationId, kind: n.kind, route: p.route, ...(p.scopeId ? { scopeId: p.scopeId } : {}) },
      });
      if (r.ok) {
        await this.prisma.pushDelivery.update({
          where: { id: delivery.id }, data: { status: 'SENT', sentAt: new Date(), attempts: { increment: 1 } },
        });
      } else if (r.permanent) {
        await this.prisma.deviceToken.update({ where: { id: t.id }, data: { disabledAt: new Date() } });
        await this.prisma.pushDelivery.update({
          where: { id: delivery.id }, data: { status: 'FAILED', lastError: r.error, attempts: { increment: 1 } },
        });
      } else {
        transient++;
        await this.prisma.pushDelivery.update({ where: { id: delivery.id }, data: { lastError: r.error, attempts: { increment: 1 } } });
      }
    }
    if (transient) throw new Error(`${transient} push deliveries failed transiently`);
  }

  /** Staged uploads never finalized, plus anything quarantined: remove the objects (TDD §8). */
  async cleanupAttachments() {
    const cutoff = new Date(Date.now() - 60 * 60 * 1000);
    const rows = await this.prisma.attachment.findMany({
      where: { OR: [{ status: 'STAGED', expiresAt: { lt: cutoff } }, { status: 'QUARANTINED' }] },
      take: 200,
    });
    for (const a of rows) {
      await this.storage.delete(a.objectKey);
      await this.prisma.attachment.update({ where: { id: a.id }, data: { status: 'DELETED' } });
    }
    if (rows.length) this.logger.log(`Removed ${rows.length} unused uploads`);
    return rows.length + (await this.expireExports());
  }

  /** BR-46: export files expire; the link must then be regenerated. Stuck jobs are failed. */
  async expireExports() {
    const now = new Date();
    const expired = await this.prisma.exportJob.findMany({
      where: { status: 'READY', expiresAt: { lt: now } }, include: { attachment: true }, take: 200,
    });
    for (const j of expired) {
      if (j.attachment && j.attachment.status !== 'DELETED') {
        await this.storage.delete(j.attachment.objectKey);
        await this.prisma.attachment.update({ where: { id: j.attachment.id }, data: { status: 'DELETED' } });
      }
      await this.prisma.exportJob.update({ where: { id: j.id }, data: { status: 'EXPIRED' } });
    }
    const stuck = await this.prisma.exportJob.updateMany({
      where: { status: { in: ['QUEUED', 'RUNNING'] }, createdAt: { lt: new Date(now.getTime() - 60 * 60 * 1000) } },
      data: { status: 'FAILED' },
    });
    return expired.length + stuck.count;
  }
}
