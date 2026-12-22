import { Injectable } from '@nestjs/common';
import { PrismaService } from '../common/prisma/prisma.service.js';

/** Recurring work becomes ordinary jobs, deduplicated per period, so any worker may enqueue it. */
@Injectable()
export class Scheduler {
  constructor(private readonly prisma: PrismaService) {}

  async tick(now = new Date()) {
    const hour = now.toISOString().slice(0, 13);
    const quarter = `${hour}:${String(Math.floor(now.getUTCMinutes() / 15) * 15).padStart(2, '0')}`;
    for (const [kind, key] of [
      ['RECURRING_GENERATE', `recurring:${quarter}`],
      ['ATTACHMENT_CLEANUP', `attachment-cleanup:${hour}`],
      ['CLAIM_AGING', `claim-aging:${hour}`],
    ] as const) {
      await this.prisma.$executeRaw`
        INSERT INTO jobs (kind, dedupe_key, payload) VALUES (${kind}, ${key}, '{}'::jsonb)
        ON CONFLICT (dedupe_key) DO NOTHING`;
    }
  }
}
