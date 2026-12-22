import { Injectable } from '@nestjs/common';
import type { Prisma, Schedule } from '@prisma/client';
import { audit } from '../../common/audit/audit.js';
import { addDays, dateOnly, DEFAULT_TZ, isoDate, isRealDate, localToday } from '../../common/dates/local-date.js';
import { Errors } from '../../common/http/errors.js';
import type { Actor } from '../../common/http/request-context.js';
import { withIdempotency } from '../../common/idempotency/idempotency.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { bumpScope, lockScope, pushUserChange, requireMember, type Tx } from '../../common/scope/scope.helpers.js';
import type { ExpenseInputDto } from '../expenses/expenses.dto.js';
import { ExpensesService } from '../expenses/expenses.service.js';
import { displayNameOf } from '../groups/groups.service.js';
import type { PersonalEntryInputDto, PersonalTemplateDto } from '../personal/personal.dto.js';
import { PersonalService } from '../personal/personal.service.js';
import { firstOnOrAfter, nextAfter, upcoming } from './calendar.js';
import { cadenceOf } from './occurrence-generator.js';
import type { CreateScheduleDto, ListSchedulesQuery, PostOccurrenceDto, SharedTemplateDto, UpdateScheduleDto } from './recurring.dto.js';

const MAX_OPEN_SCHEDULES = 50;
const MAX_START_AHEAD_DAYS = 366;

type Access = { view: boolean; manage: boolean };

/**
 * BR-40 – BR-43 / M33 – M35. A schedule is a template, never a posted expense:
 * the worker turns due dates into drafts, and a person reviews and posts each
 * draft through the normal expense or personal-record path.
 */
@Injectable()
export class RecurringService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly expenses: ExpensesService,
    private readonly personal: PersonalService,
  ) {}

  create(actor: Actor, dto: CreateScheduleDto, operationKey: string | undefined) {
    return this.prisma.$transaction((tx) =>
      withIdempotency(tx, actor.userId, operationKey, { op: 'schedule.create', payload: dto }, async () => {
        const tz = await this.tzOf(tx, actor.userId);
        const template = await this.checkTemplate(tx, actor.userId, dto.kind, dto.scopeId, dto.shared, dto.personal);
        const end = dto.endDate ?? null;
        this.checkDates(dto.startDate, end, localToday(tz));
        const open = await tx.schedule.count({ where: { ownerId: actor.userId, status: { in: ['ACTIVE', 'PAUSED'] } } });
        if (open >= MAX_OPEN_SCHEDULES) throw Errors.rule('TOO_MANY_SCHEDULES', `You can have up to ${MAX_OPEN_SCHEDULES} schedules`);

        const s = await tx.schedule.create({
          data: {
            ownerId: actor.userId, scopeId: dto.kind === 'SHARED' ? dto.scopeId! : null, kind: dto.kind, template,
            frequency: dto.frequency, timezone: tz, startDate: dateOnly(dto.startDate), endDate: end ? dateOnly(end) : null,
            anchorDay: Number(dto.startDate.slice(8, 10)), nextDate: dateOnly(dto.startDate), status: 'ACTIVE',
          },
        });
        await this.changed(tx, s);
        await audit(tx, actor, { action: 'SCHEDULE_CREATE', targetType: 'schedule', targetId: s.id });
        return this.detailIn(tx, s.id, actor.userId);
      }),
    );
  }

  /** M33: only schedules the caller may see. */
  async list(userId: string, q: ListSchedulesQuery) {
    let where: Prisma.ScheduleWhereInput;
    if (q.scopeId) {
      await requireMember(this.prisma, q.scopeId, userId);
      where = { scopeId: q.scopeId };
    } else {
      const mine: Prisma.ScheduleWhereInput = { kind: 'PERSONAL', ownerId: userId };
      const shared: Prisma.ScheduleWhereInput = { kind: 'SHARED', scope: { memberships: { some: { userId, status: 'ACTIVE' } } } };
      where = q.kind === 'personal' ? mine : q.kind === 'shared' ? shared : { OR: [mine, shared] };
    }
    const rows = await this.prisma.schedule.findMany({
      where,
      include: {
        scope: { include: { group: true, memberships: { include: { user: true } } } },
        _count: { select: { occurrences: { where: { status: 'DRAFT' } } } },
      },
      orderBy: [{ nextDate: { sort: 'asc', nulls: 'last' } }, { createdAt: 'desc' }],
      take: 200,
    });
    const order = { ACTIVE: 0, PAUSED: 1, ENDED: 2 } as Record<string, number>;
    return {
      items: rows
        .map((s) => ({ ...this.summaryView(s, userId), draftCount: s._count.occurrences }))
        .sort((a, b) => (b.draftCount > 0 ? 1 : 0) - (a.draftCount > 0 ? 1 : 0) || order[a.status] - order[b.status]),
    };
  }

  detail(userId: string, id: string) {
    return this.prisma.$transaction((tx) => this.detailIn(tx, id, userId));
  }

  update(actor: Actor, id: string, dto: UpdateScheduleDto) {
    return this.prisma.$transaction(async (tx) => {
      const s = await this.lockFor(tx, actor.userId, id);
      if (s.status === 'ENDED') throw Errors.rule('SCHEDULE_ENDED', 'This schedule has ended. Create a new one.');
      if (s.revision !== dto.expectedRevision) {
        throw Errors.conflict('REVISION_CONFLICT', 'This schedule changed. Refresh and try again.', { currentRevision: s.revision });
      }
      if ((dto.shared && s.kind !== 'SHARED') || (dto.personal && s.kind !== 'PERSONAL')) {
        throw Errors.badRequest('TEMPLATE_KIND_MISMATCH', 'Send the template that matches this schedule');
      }
      const data: Prisma.ScheduleUpdateInput = { revision: s.revision + 1, updatedAt: new Date() };
      if (dto.shared || dto.personal) {
        data.template = await this.checkTemplate(tx, actor.userId, s.kind as 'SHARED' | 'PERSONAL', s.scopeId ?? undefined, dto.shared, dto.personal);
      }
      const today = localToday(s.timezone);
      let start = isoDate(s.startDate);
      let next = s.nextDate ? isoDate(s.nextDate) : null;
      const cadenceChanged = (dto.frequency && dto.frequency !== s.frequency) || (dto.startDate && dto.startDate !== start);
      if (cadenceChanged) {
        start = dto.startDate ?? (next && next > today ? next : today);
        data.frequency = dto.frequency ?? s.frequency;
        data.startDate = dateOnly(start);
        data.anchorDay = Number(start.slice(8, 10));
        next = start;
      }
      const end = dto.endDate !== undefined ? dto.endDate : s.endDate ? isoDate(s.endDate) : null;
      if (cadenceChanged) this.checkDates(start, end, today);
      else if (end && (!isRealDate(end) || end < start)) throw Errors.rule('END_BEFORE_START', 'The end date must be on or after the start date');
      data.endDate = end ? dateOnly(end) : null;
      if (next && end && next > end) {
        next = null;
        data.status = 'ENDED';
      }
      data.nextDate = next ? dateOnly(next) : null;

      // Drafts already created keep their own snapshot (BR-43: future runs only).
      const updated = await tx.schedule.update({ where: { id }, data });
      await this.changed(tx, updated);
      await audit(tx, actor, { action: 'SCHEDULE_EDIT', targetType: 'schedule', targetId: id, metadata: { revision: updated.revision } });
      return this.detailIn(tx, id, actor.userId);
    });
  }

  /** BR-42: pause stops new drafts; existing drafts stay reviewable. */
  pause(actor: Actor, id: string) {
    return this.transition(actor, id, async (tx, s) => {
      if (s.status === 'PAUSED') return null;
      if (s.status !== 'ACTIVE') throw Errors.rule('SCHEDULE_ENDED', 'This schedule has ended');
      return { status: 'PAUSED' };
    });
  }

  /** BR-42: resume continues from the next future date, never back-filling the paused period. */
  resume(actor: Actor, id: string) {
    return this.transition(actor, id, async (tx, s) => {
      if (s.status === 'ACTIVE') return null;
      if (s.status !== 'PAUSED') throw Errors.rule('SCHEDULE_ENDED', 'This schedule has ended');
      // BR-43: people on a shared template must all still be eligible.
      await this.checkTemplate(tx, actor.userId, s.kind as 'SHARED' | 'PERSONAL', s.scopeId ?? undefined,
        s.kind === 'SHARED' ? (stripV(s.template) as unknown as SharedTemplateDto) : undefined,
        s.kind === 'PERSONAL' ? (stripV(s.template) as unknown as PersonalTemplateDto) : undefined);
      const next = nextAfter(cadenceOf(s), localToday(s.timezone));
      const ended = s.endDate !== null && next > isoDate(s.endDate);
      return ended ? { status: 'ENDED', nextDate: null } : { status: 'ACTIVE', nextDate: dateOnly(next) };
    });
  }

  end(actor: Actor, id: string) {
    return this.transition(actor, id, async (_tx, s) => (s.status === 'ENDED' ? null : { status: 'ENDED', nextDate: null }));
  }

  /** BR-42: skip marks one draft skipped; nothing is posted. */
  skip(actor: Actor, occurrenceId: string) {
    return this.prisma.$transaction(async (tx) => {
      const { schedule, occ } = await this.lockOccurrence(tx, actor.userId, occurrenceId);
      if (occ.status === 'POSTED') throw Errors.rule('ALREADY_POSTED', 'This draft was already added');
      if (occ.status === 'DRAFT') {
        await tx.occurrence.update({ where: { id: occ.id }, data: { status: 'SKIPPED', updatedAt: new Date() } });
        await this.changed(tx, schedule);
      }
      return this.detailIn(tx, schedule.id, actor.userId);
    });
  }

  /**
   * M35: post a reviewed draft exactly once, through the normal posting path,
   * in the same transaction as marking the draft posted.
   */
  post(actor: Actor, occurrenceId: string, dto: PostOccurrenceDto, operationKey: string | undefined) {
    return this.prisma.$transaction((tx) =>
      withIdempotency(tx, actor.userId, operationKey, { op: 'occurrence.post', payload: { occurrenceId, dto } }, async () => {
        const { schedule, occ } = await this.lockOccurrence(tx, actor.userId, occurrenceId);
        if (occ.status !== 'DRAFT') {
          throw Errors.rule(occ.status === 'POSTED' ? 'ALREADY_POSTED' : 'OCCURRENCE_SKIPPED',
            occ.status === 'POSTED' ? 'This draft was already added' : 'This draft was skipped');
        }
        if (schedule.kind === 'SHARED') {
          if (dto.personal) throw Errors.badRequest('TEMPLATE_KIND_MISMATCH');
          const body = dto.expense ?? (occ.snapshot as unknown as ExpenseInputDto);
          const expenseId = await this.expenses.createIn(tx, actor, schedule.scopeId!, body);
          await tx.occurrence.update({ where: { id: occ.id }, data: { status: 'POSTED', expenseId, updatedAt: new Date() } });
          return {
            occurrenceId: occ.id, status: 'POSTED', scheduleId: schedule.id,
            expense: await this.expenses.detailForUser(tx, expenseId, actor.userId),
          };
        }
        if (dto.expense) throw Errors.badRequest('TEMPLATE_KIND_MISMATCH');
        const body = dto.personal ?? (occ.snapshot as unknown as PersonalEntryInputDto);
        const entry = await this.personal.createIn(tx, actor, body, { checkDuplicate: false });
        await tx.occurrence.update({ where: { id: occ.id }, data: { status: 'POSTED', personalEntryId: entry.id, updatedAt: new Date() } });
        return { occurrenceId: occ.id, status: 'POSTED', scheduleId: schedule.id, entry: this.personal.view(entry) };
      }),
    );
  }

  // ---- internals ----

  private async transition(actor: Actor, id: string, decide: (tx: Tx, s: Schedule) => Promise<Prisma.ScheduleUpdateInput | null>) {
    return this.prisma.$transaction(async (tx) => {
      const s = await this.lockFor(tx, actor.userId, id);
      const data = await decide(tx, s);
      if (data) {
        const updated = await tx.schedule.update({ where: { id }, data: { ...data, updatedAt: new Date() } });
        await this.changed(tx, updated);
        await audit(tx, actor, { action: `SCHEDULE_${data.status as string}`, targetType: 'schedule', targetId: id });
      }
      return this.detailIn(tx, id, actor.userId);
    });
  }

  /** Scope lock first (if shared), then the schedule row; caller must be allowed to manage it. */
  private async lockFor(tx: Tx, userId: string, id: string): Promise<Schedule> {
    const first = await tx.schedule.findUnique({ where: { id } });
    if (!first) throw Errors.notFound('SCHEDULE_NOT_FOUND');
    if (first.scopeId) await lockScope(tx, first.scopeId).catch(() => { throw Errors.notFound('SCHEDULE_NOT_FOUND'); });
    await tx.$queryRaw`SELECT id FROM schedules WHERE id = ${id}::uuid FOR UPDATE`;
    const s = await tx.schedule.findUniqueOrThrow({ where: { id } });
    const access = await this.access(tx, userId, s);
    if (!access.view) throw Errors.notFound('SCHEDULE_NOT_FOUND');
    if (!access.manage) throw Errors.forbidden('NOT_SCHEDULE_MANAGER', 'Only the person who set this up or a group admin can change it');
    return s;
  }

  private async lockOccurrence(tx: Tx, userId: string, occurrenceId: string) {
    const o = await tx.occurrence.findUnique({ where: { id: occurrenceId } });
    if (!o) throw Errors.notFound('OCCURRENCE_NOT_FOUND');
    const schedule = await this.lockFor(tx, userId, o.scheduleId).catch((e: unknown) => {
      if ((e as { status?: number }).status === 404) throw Errors.notFound('OCCURRENCE_NOT_FOUND');
      throw e;
    });
    await tx.$queryRaw`SELECT id FROM occurrences WHERE id = ${occurrenceId}::uuid FOR UPDATE`;
    const occ = await tx.occurrence.findUniqueOrThrow({ where: { id: occurrenceId } });
    return { schedule, occ };
  }

  private async access(tx: Tx, userId: string, s: Pick<Schedule, 'kind' | 'ownerId' | 'scopeId'>): Promise<Access> {
    if (s.kind === 'PERSONAL') return { view: s.ownerId === userId, manage: s.ownerId === userId };
    const m = await tx.membership.findUnique({ where: { scopeId_userId: { scopeId: s.scopeId!, userId } } });
    if (!m || m.status !== 'ACTIVE') return { view: false, manage: false };
    return { view: true, manage: s.ownerId === userId || m.role === 'OWNER' || m.role === 'ADMIN' };
  }

  /** Validates and normalises a template. For shared ones this locks the scope first. */
  private async checkTemplate(
    tx: Tx, userId: string, kind: 'SHARED' | 'PERSONAL', scopeId: string | undefined,
    shared: SharedTemplateDto | undefined, personal: PersonalTemplateDto | undefined,
  ): Promise<Prisma.InputJsonObject> {
    if (kind === 'SHARED') {
      if (!scopeId || !shared || personal) throw Errors.badRequest('TEMPLATE_REQUIRED', 'A shared schedule needs a group and an expense template');
      const scope = await lockScope(tx, scopeId);
      await requireMember(tx, scopeId, userId);
      await this.expenses.requireWritable(tx, scope);
      await this.expenses.validateTemplate(tx, scopeId, userId, shared);
      return { ...(JSON.parse(JSON.stringify(shared)) as Prisma.InputJsonObject), v: 1, title: shared.title.trim() };
    }
    if (!personal || shared) throw Errors.badRequest('TEMPLATE_REQUIRED', 'A personal schedule needs a record template');
    await this.personal.validate(tx, userId, personal);
    return { ...(JSON.parse(JSON.stringify(personal)) as Prisma.InputJsonObject), v: 1, title: personal.title.trim() };
  }

  /** M34: starts today or later (in the schedule's time zone), within a year; end inclusive. */
  private checkDates(start: string, end: string | null, today: string) {
    if (!isRealDate(start) || (end !== null && !isRealDate(end))) throw Errors.rule('DATE_INVALID', 'Choose valid dates');
    if (start < today) throw Errors.rule('START_IN_PAST', 'Start today or later');
    if (start > addDays(today, MAX_START_AHEAD_DAYS)) throw Errors.rule('START_TOO_FAR', 'Start within the next year');
    if (end !== null && end < start) throw Errors.rule('END_BEFORE_START', 'The end date must be on or after the start date');
  }

  private async changed(tx: Tx, s: Pick<Schedule, 'id' | 'scopeId' | 'ownerId'>) {
    const change = { type: 'SCHEDULE_CHANGED', scheduleId: s.id };
    if (s.scopeId) await bumpScope(tx, s.scopeId, change);
    else await pushUserChange(tx, s.ownerId, change);
  }

  private async tzOf(tx: Tx, userId: string) {
    return (await tx.preference.findUnique({ where: { userId } }))?.timezone ?? DEFAULT_TZ;
  }

  private async detailIn(tx: Tx, id: string, userId: string) {
    const s = await tx.schedule.findUnique({
      where: { id },
      include: {
        scope: { include: { group: true, memberships: { include: { user: true } } } },
        occurrences: { orderBy: { localDate: 'desc' }, take: 60 },
      },
    });
    if (!s) throw Errors.notFound('SCHEDULE_NOT_FOUND');
    const access = await this.access(tx, userId, s);
    if (!access.view) throw Errors.notFound('SCHEDULE_NOT_FOUND');
    const names = new Map((s.scope?.memberships ?? []).map((m) => [m.id, { name: displayNameOf(m.user), isMe: m.userId === userId, active: m.status === 'ACTIVE' }]));
    const t = stripV(s.template) as Record<string, unknown>;
    const withNames = (rows: unknown) =>
      ((rows as { membershipId: string }[] | undefined) ?? []).map((r) => ({
        ...r, displayName: names.get(r.membershipId)?.name ?? 'Former member', isMe: names.get(r.membershipId)?.isMe ?? false,
        active: names.get(r.membershipId)?.active ?? false,
      }));
    const template = s.kind === 'SHARED' ? { ...t, payers: withNames(t.payers), participants: withNames(t.participants) } : t;
    const today = localToday(s.timezone);
    const end = s.endDate ? isoDate(s.endDate) : null;
    const occView = (o: (typeof s.occurrences)[number]) => {
      const snap = o.snapshot as { title?: string; amountPaise?: string; kind?: string };
      return {
        occurrenceId: o.id, localDate: isoDate(o.localDate), status: o.status, title: snap.title ?? '', amountPaise: snap.amountPaise ?? '0',
        snapshot: o.snapshot, outdated: o.templateRevision < s.revision, expenseId: o.expenseId, personalEntryId: o.personalEntryId,
      };
    };
    return {
      ...this.summaryView(s, userId, access.manage),
      timezone: s.timezone,
      template,
      upcoming: s.status === 'ACTIVE' && s.nextDate ? upcoming(cadenceOf(s), isoDate(s.nextDate), 5, end) : [],
      resumeFrom: s.status === 'PAUSED' ? (() => {
        const n = nextAfter(cadenceOf(s), today);
        return end && n > end ? null : n;
      })() : null,
      drafts: s.occurrences.filter((o) => o.status === 'DRAFT').reverse().map(occView),
      past: s.occurrences.filter((o) => o.status !== 'DRAFT').slice(0, 20).map(occView),
      firstFutureDate: firstOnOrAfter(cadenceOf(s), today),
    };
  }

  private summaryView(
    s: Schedule & { scope: { kind: string; group: { name: string } | null; memberships: { userId: string; user: { displayName: string; status: string } }[] } | null },
    userId: string,
    canManage?: boolean,
  ) {
    const t = s.template as { title?: string; amountPaise?: string; kind?: string; categoryId?: string };
    const scopeTitle = s.scope
      ? s.scope.group?.name ?? displayNameOf(s.scope.memberships.find((m) => m.userId !== userId)?.user ?? { displayName: 'Friend', status: 'ACTIVE' })
      : null;
    return {
      scheduleId: s.id,
      kind: s.kind,
      scopeId: s.scopeId,
      scopeKind: s.scope?.kind ?? null,
      scopeTitle,
      title: t.title ?? '',
      amountPaise: t.amountPaise ?? '0',
      entryKind: s.kind === 'PERSONAL' ? (t.kind ?? 'EXPENSE') : null,
      categoryId: t.categoryId ?? null,
      frequency: s.frequency,
      status: s.status,
      startDate: isoDate(s.startDate),
      endDate: s.endDate ? isoDate(s.endDate) : null,
      nextDate: s.nextDate ? isoDate(s.nextDate) : null,
      revision: s.revision,
      isMine: s.ownerId === userId,
      ...(canManage !== undefined ? { canManage } : { canManage: s.ownerId === userId }),
    };
  }
}

function stripV(template: unknown): Record<string, unknown> {
  const { v: _v, ...rest } = (template ?? {}) as Record<string, unknown>;
  return rest;
}
