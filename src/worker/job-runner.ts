import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../common/prisma/prisma.service.js';
import { JobHandlers } from './job-handlers.js';

export const MAX_ATTEMPTS = 6;
const LEASE = '2 minutes';

interface ClaimedJob {
  id: string;
  kind: string;
  payload: Record<string, unknown>;
  attempts: number;
  lease_token: string;
}

/**
 * PostgreSQL-backed durable jobs (TDD §2: no Redis at launch). A job is leased,
 * so a crashed worker's job is picked up again when the lease runs out.
 * Failures retry with exponential backoff and jitter; after MAX_ATTEMPTS the
 * job is FAILED (dead letter) for operators to review in the admin console.
 */
@Injectable()
export class JobRunner {
  private readonly logger = new Logger(JobRunner.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly handlers: JobHandlers,
  ) {}

  async runBatch(limit = 10): Promise<number> {
    const jobs = await this.prisma.$queryRaw<ClaimedJob[]>`
      UPDATE jobs SET status = 'RUNNING', lease_until = now() + ${LEASE}::interval,
                      lease_token = gen_random_uuid(), attempts = attempts + 1
      WHERE id IN (
        SELECT id FROM jobs
        WHERE (status = 'QUEUED' AND available_at <= now()) OR (status = 'RUNNING' AND lease_until < now())
        ORDER BY available_at, id LIMIT ${limit} FOR UPDATE SKIP LOCKED)
      RETURNING id, kind, payload, attempts, lease_token`;

    for (const job of jobs) {
      try {
        await this.handlers.run(job.kind, job.payload);
        await this.prisma.$executeRaw`
          UPDATE jobs SET status = 'DONE', lease_until = NULL, last_error = NULL
          WHERE id = ${job.id}::uuid AND lease_token = ${job.lease_token}::uuid`;
      } catch (e) {
        const error = String(e instanceof Error ? e.message : e).slice(0, 500);
        if (job.attempts >= MAX_ATTEMPTS) {
          this.logger.error(`Job ${job.kind} ${job.id} failed permanently: ${error}`);
          await this.prisma.$executeRaw`
            UPDATE jobs SET status = 'FAILED', lease_until = NULL, last_error = ${error}
            WHERE id = ${job.id}::uuid AND lease_token = ${job.lease_token}::uuid`;
        } else {
          const delaySec = backoffSeconds(job.attempts);
          await this.prisma.$executeRaw`
            UPDATE jobs SET status = 'QUEUED', lease_until = NULL, last_error = ${error},
                            available_at = now() + make_interval(secs => ${delaySec})
            WHERE id = ${job.id}::uuid AND lease_token = ${job.lease_token}::uuid`;
        }
      }
    }
    return jobs.length;
  }
}

/** 30 s, 60 s, 2 min, 4 min … capped at 1 h, with ±20 % jitter. */
export function backoffSeconds(attempt: number): number {
  const base = Math.min(30 * 2 ** (attempt - 1), 3600);
  return Math.round(base * (0.8 + Math.random() * 0.4));
}
