import type { Prisma, PrismaClient, Schedule } from '@prisma/client';
import { outbox } from '../../common/audit/audit.js';
import { dateOnly, isoDate, localToday } from '../../common/dates/local-date.js';
import { bumpScope, lockScope, pushUserChange, type LockedScope, type Tx } from '../../common/scope/scope.helpers.js';
import { nextAfter, type Cadence, type Frequency } from './calendar.js';

/** After an outage, at most this many missed drafts per schedule per run; the rest come next run. */
export const MAX_DRAFTS_PER_RUN = 31;

export const cadenceOf = (s: Pick<Schedule, 'frequency' | 'startDate' | 'anchorDay'>): Cadence => ({
  frequency: s.frequency as Frequency,
  startDate: isoDate(s.startDate),
  anchorDay: s.anchorDay,
});

/** The stored template without its version marker, plus this occurrence's date. */
export function snapshotFor(s: Pick<Schedule, 'kind' | 'template'>, localDate: string): Prisma.InputJsonObject {
  const { v: _v, ...fields } = s.template as Record<string, Prisma.InputJsonValue>;
  return s.kind === 'SHARED' ? { ...fields, expenseDate: localDate } : { ...fields, entryDate: localDate };
}

/**
 * BR-42 worker step: due schedules become review-first drafts, never posted
 * or paid automatically. The unique (schedule, local date) key makes retries
 * and parallel workers harmless. Missed days after downtime each get their own
 * draft. A shared schedule whose people are no longer eligible is paused and
 * its creator told (BR-43).
 */
export async function generateDueDrafts(prisma: PrismaClient, now = new Date()): Promise<number> {
  const due = await prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM schedules
    WHERE status = 'ACTIVE' AND next_date IS NOT NULL
      AND next_date <= (${now}::timestamptz AT TIME ZONE timezone)::date
    ORDER BY next_date LIMIT 200`;
  let created = 0;
  for (const { id } of due) {
    created += await prisma.$transaction((tx) => generateFor(tx, id, now));
  }
  return created;
}

async function generateFor(tx: Tx, id: string, now: Date): Promise<number> {
  const first = await tx.schedule.findUnique({ where: { id } });
  if (!first) return 0;
  // Lock order: scope first, then the schedule (TDD §5).
  const scope = first.scopeId ? await lockScope(tx, first.scopeId) : null;
  const locked = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM schedules WHERE id = ${id}::uuid AND status = 'ACTIVE' FOR UPDATE SKIP LOCKED`;
  if (locked.length === 0) return 0;
  const s = await tx.schedule.findUniqueOrThrow({ where: { id } });
  if (!s.nextDate) return 0;
  const title = String((s.template as { title?: string }).title ?? '');

  if (s.kind === 'SHARED' && scope) {
    const problem = await sharedProblem(tx, s, scope);
    if (problem) {
      await tx.schedule.update({ where: { id }, data: { status: 'PAUSED', updatedAt: new Date() } });
      await outbox(tx, {
        scopeId: s.scopeId!, eventType: 'SCHEDULE_PAUSED', dedupeKey: `schedule-paused:${id}:${s.revision}:${isoDate(s.nextDate)}`,
        payload: { scheduleId: id, ownerId: s.ownerId, reason: problem, title },
      });
      await bumpScope(tx, s.scopeId!, { type: 'SCHEDULE_PAUSED', scheduleId: id });
      return 0;
    }
  }

  const today = localToday(s.timezone, now);
  const cadence = cadenceOf(s);
  const end = s.endDate ? isoDate(s.endDate) : null;
  let next: string | null = isoDate(s.nextDate);
  let made = 0;
  let steps = 0;
  let last: string | null = null;
  while (next && next <= today && steps < MAX_DRAFTS_PER_RUN) {
    steps++;
    made += await tx.$executeRaw`
      INSERT INTO occurrences (schedule_id, local_date, template_revision, snapshot)
      VALUES (${id}::uuid, ${next}::date, ${s.revision}, ${JSON.stringify(snapshotFor(s, next))}::jsonb)
      ON CONFLICT (schedule_id, local_date) DO NOTHING`;
    last = next;
    next = nextAfter(cadence, next);
    if (end && next > end) next = null;
  }
  await tx.schedule.update({
    where: { id },
    data: { nextDate: next ? dateOnly(next) : null, status: next ? 'ACTIVE' : 'ENDED', updatedAt: new Date() },
  });

  if (made > 0) {
    await outbox(tx, {
      scopeId: s.scopeId ?? undefined, eventType: 'RECURRING_DUE', dedupeKey: `recurring-due:${id}:${last}`,
      payload: { scheduleId: id, ownerId: s.ownerId, count: made, title, kind: s.kind },
    });
  }
  if (made > 0 || !next) {
    const change = { type: 'SCHEDULE_DRAFTS', scheduleId: id };
    if (s.scopeId) await bumpScope(tx, s.scopeId, change);
    else await pushUserChange(tx, s.ownerId, change);
  }
  return made;
}

/** Why a shared schedule can no longer produce valid drafts, or null. */
async function sharedProblem(tx: Tx, s: Schedule, scope: LockedScope): Promise<string | null> {
  if (scope.status !== 'ACTIVE') return 'SCOPE_INACTIVE';
  if (scope.kind === 'DIRECT') {
    const f = await tx.scope.findUnique({ where: { id: scope.id }, include: { friendship: true } });
    if (f?.friendship?.status !== 'ACTIVE') return 'SCOPE_INACTIVE';
  }
  const t = s.template as { payers?: { membershipId: string }[]; participants?: { membershipId: string }[]; categoryId?: string };
  const ids = new Set([...(t.payers ?? []), ...(t.participants ?? [])].map((x) => x.membershipId));
  const active = await tx.membership.count({ where: { scopeId: scope.id, id: { in: [...ids] }, status: 'ACTIVE' } });
  const creator = await tx.membership.findFirst({ where: { scopeId: scope.id, userId: s.ownerId, status: 'ACTIVE' } });
  if (active !== ids.size || !creator) return 'MEMBER_INACTIVE';
  const category = t.categoryId ? await tx.category.findUnique({ where: { id: t.categoryId } }) : null;
  if (!category?.active) return 'CATEGORY_INACTIVE';
  return null;
}
