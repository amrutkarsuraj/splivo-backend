import { Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../common/prisma/prisma.service.js';
import { renderOutbox } from './notification-renderer.js';

/**
 * Committed outbox rows → inbox notifications (unique per event, recipient and
 * kind) → one PUSH_SEND job each. One row per transaction, claimed with SKIP
 * LOCKED, so several workers can run and a bad row never blocks the rest.
 */
@Injectable()
export class OutboxDispatcher {
  private readonly logger = new Logger(OutboxDispatcher.name);

  constructor(private readonly prisma: PrismaService) {}

  /** Returns how many outbox rows were processed. */
  async dispatch(limit = 50): Promise<number> {
    let done = 0;
    while (done < limit) {
      const processed = await this.dispatchOne();
      if (!processed) break;
      done++;
    }
    return done;
  }

  private async dispatchOne(): Promise<boolean> {
    // Holder object: TypeScript does not track assignments made inside the transaction callback.
    const claimed: { id: string | null } = { id: null };
    try {
      return await this.prisma.$transaction(async (tx) => {
        const [next] = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM outbox WHERE processed_at IS NULL ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`;
        if (!next) return false;
        claimed.id = next.id;
        const row = await tx.outbox.findUniqueOrThrow({ where: { id: next.id } });
        for (const n of await renderOutbox(tx, row)) {
          const inserted = await tx.$queryRaw<{ id: string }[]>`
            INSERT INTO notifications (outbox_id, user_id, kind, payload)
            VALUES (${row.id}::uuid, ${n.userId}::uuid, ${n.kind}, ${JSON.stringify(n.payload)}::jsonb)
            ON CONFLICT (outbox_id, user_id, kind) DO NOTHING RETURNING id`;
          if (inserted[0]) {
            await tx.job.upsert({
              where: { dedupeKey: `push:${inserted[0].id}` },
              create: { kind: 'PUSH_SEND', dedupeKey: `push:${inserted[0].id}`, payload: { notificationId: inserted[0].id } as Prisma.InputJsonObject },
              update: {},
            });
          }
        }
        await tx.outbox.update({ where: { id: row.id }, data: { processedAt: new Date() } });
        return true;
      });
    } catch (e) {
      const id = claimed.id;
      if (!id) throw e;
      // A rendering bug must not wedge the queue: record it and move on. Notifications are best effort.
      this.logger.error(`Outbox ${id} could not be rendered: ${String(e)}`);
      await this.prisma.outbox.update({ where: { id }, data: { processedAt: new Date() } });
      return true;
    }
  }
}
