import { Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { isRealDate } from '../../common/dates/local-date.js';
import { DEFERRED_FLAGS, isDeferred, isKillSwitch, KILL_SWITCHES } from '../../common/flags/flags.js';
import { Errors } from '../../common/http/errors.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { bumpScope, lockScope } from '../../common/scope/scope.helpers.js';
import { outbox } from '../../common/audit/audit.js';
import { raw, text, toCsv } from '../reports/csv.js';
import { FirebaseService } from '../../common/auth/firebase.service.js';
import { OBJECT_STORAGE, type ObjectStorage } from '../../common/storage/object-storage.js';
import { eraseUser } from './account-erasure.js';
import { maskEmail } from './staff-crypto.js';
import { staffAudit, type StaffContext } from './staff-guard.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY = 86_400_000;

export interface Page {
  page?: number;
  limit?: number;
}
const paging = (p: Page) => {
  const limit = Math.min(Math.max(p.limit ?? 25, 1), 100);
  const page = Math.max(p.page ?? 1, 1);
  return { take: limit, skip: (page - 1) * limit, page, limit };
};

/** Optional YYYY-MM-DD range (UTC days) for dashboard and audit filters; defaults to the last 30 days. */
export function utcRange(from?: string, to?: string): { from: Date; to: Date } {
  if ((from && !isRealDate(from)) || (to && !isRealDate(to))) throw Errors.rule('DATE_INVALID', 'Choose valid dates');
  const end = to ? new Date(`${to}T00:00:00Z`).getTime() + DAY : Date.now();
  const start = from ? new Date(`${from}T00:00:00Z`).getTime() : end - 30 * DAY;
  if (start >= end) throw Errors.rule('RANGE_INVALID', 'The end date must be on or after the start date');
  if (end - start > 400 * DAY) throw Errors.rule('RANGE_TOO_LONG', 'Choose a range of at most 400 days');
  return { from: new Date(start), to: new Date(end) };
}

const countBy = <K extends string>(rows: { key: K; n: number }[]) => Object.fromEntries(rows.map((r) => [r.key, r.n]));

/**
 * A02 – A04, A06 – A08. Aggregates and metadata only: no expense titles, notes,
 * amounts or personal records. Balances are never written here; the only
 * ledger-adjacent action is freezing a scope's writes (TDD §9 incident flow).
 */
@Injectable()
export class AdminOpsService {
  private readonly logger = new Logger(AdminOpsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly firebase: FirebaseService,
    @Inject(OBJECT_STORAGE) private readonly storage: ObjectStorage,
  ) {}

  // ---- A02 dashboard ----

  async dashboard(from?: string, to?: string) {
    const r = utcRange(from, to);
    const now = new Date();
    const q = <T>(sql: Prisma.Sql) => this.prisma.$queryRaw<T>(sql);
    const [users, groups, jobs, tickets, push, occurrences, schedules] = await Promise.all([
      q<{ key: string; n: number }[]>(Prisma.sql`SELECT status AS key, count(*)::int AS n FROM users GROUP BY status`),
      q<{ key: string; n: number }[]>(Prisma.sql`SELECT status AS key, count(*)::int AS n FROM scopes WHERE kind = 'GROUP' GROUP BY status`),
      q<{ key: string; n: number }[]>(Prisma.sql`SELECT status AS key, count(*)::int AS n FROM jobs GROUP BY status`),
      q<{ key: string; n: number }[]>(Prisma.sql`SELECT status AS key, count(*)::int AS n FROM tickets GROUP BY status`),
      q<{ key: string; n: number }[]>(Prisma.sql`
        SELECT d.status AS key, count(*)::int AS n FROM push_deliveries d JOIN notifications n ON n.id = d.notification_id
        WHERE n.created_at >= ${r.from} AND n.created_at < ${r.to} GROUP BY d.status`),
      q<{ key: string; n: number }[]>(Prisma.sql`
        SELECT status AS key, count(*)::int AS n FROM occurrences WHERE created_at >= ${r.from} AND created_at < ${r.to} GROUP BY status`),
      q<{ key: string; n: number }[]>(Prisma.sql`SELECT status AS key, count(*)::int AS n FROM schedules GROUP BY status`),
    ]);
    const [newUsers, newGroups, activeSessions, staffSessions, unassigned, openDisputes, pendingRequests, mismatched, failedJobs, stuckJobs] =
      await Promise.all([
        this.prisma.user.count({ where: { createdAt: { gte: r.from, lt: r.to } } }),
        this.prisma.scope.count({ where: { kind: 'GROUP', createdAt: { gte: r.from, lt: r.to } } }),
        this.prisma.session.count({ where: { revokedAt: null, lastSeenAt: { gte: new Date(now.getTime() - 30 * DAY) } } }),
        this.prisma.staffSession.count({ where: { revokedAt: null, stage: 'ACTIVE', expiresAt: { gt: now } } }),
        this.prisma.ticket.count({ where: { status: { in: ['OPEN', 'IN_PROGRESS'] }, assignedStaffId: null } }),
        this.prisma.dispute.count({ where: { status: 'OPEN' } }),
        this.prisma.accountRequest.count({ where: { status: { in: ['PENDING', 'IN_REVIEW'] } } }),
        q<{ n: number }[]>(Prisma.sql`SELECT count(DISTINCT scope_id)::int AS n FROM balance_mismatches`),
        this.prisma.job.count({ where: { status: 'FAILED', createdAt: { gte: r.from, lt: r.to } } }),
        this.prisma.job.count({ where: { status: 'QUEUED', availableAt: { lt: new Date(now.getTime() - 15 * 60_000) } } }),
      ]);
    return {
      range: { from: r.from.toISOString(), to: r.to.toISOString() },
      users: { byStatus: countBy(users), newInRange: newUsers, activeSessions30d: activeSessions },
      groups: { byStatus: countBy(groups), newInRange: newGroups, scopesWithBalanceMismatch: mismatched[0]?.n ?? 0 },
      jobs: { byStatus: countBy(jobs), failedInRange: failedJobs, overdue: stuckJobs },
      notifications: { pushByStatus: countBy(push) },
      recurring: { schedulesByStatus: countBy(schedules), occurrencesInRange: countBy(occurrences) },
      support: { ticketsByStatus: countBy(tickets), unassigned, openDisputes, pendingAccountRequests: pendingRequests },
      staff: { activeSessions: staffSessions },
    };
  }

  // ---- A03 users ----

  async users(query: Page & { q?: string; status?: string }) {
    const { take, skip, page, limit } = paging(query);
    const q = query.q?.trim();
    const where: Prisma.UserWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      // Permitted identifiers only: exact user ID or exact email. No browsing by name.
      ...(q ? (UUID.test(q) ? { id: q } : { email: { equals: q, mode: 'insensitive' as const } }) : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.user.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], take, skip }),
      this.prisma.user.count({ where }),
    ]);
    return {
      page,
      limit,
      total,
      items: rows.map((u) => ({ id: u.id, displayName: u.displayName, email: maskEmail(u.email), status: u.status, createdAt: u.createdAt })),
    };
  }

  /** Viewing a user's detail is itself audited. */
  async user(staff: StaffContext, userId: string) {
    const u = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!u) throw Errors.notFound('USER_NOT_FOUND');
    const [groups, sessions, lastSeen, tickets, requests, actions] = await Promise.all([
      this.prisma.membership.count({ where: { userId, status: 'ACTIVE', scope: { kind: 'GROUP' } } }),
      this.prisma.session.count({ where: { userId, revokedAt: null } }),
      this.prisma.session.findFirst({ where: { userId }, orderBy: { lastSeenAt: 'desc' }, select: { lastSeenAt: true } }),
      this.prisma.ticket.findMany({ where: { ownerId: userId }, orderBy: { createdAt: 'desc' }, take: 10, select: { id: true, subject: true, status: true, createdAt: true } }),
      this.prisma.accountRequest.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 10 }),
      this.prisma.auditEntry.findMany({
        where: { targetType: 'user', targetId: userId, staffId: { not: null } },
        orderBy: { createdAt: 'desc' },
        take: 20,
        include: { staff: { select: { email: true } } },
      }),
    ]);
    await staffAudit(this.prisma, staff, { action: 'USER_VIEWED', targetType: 'user', targetId: userId });
    return {
      id: u.id,
      displayName: u.displayName,
      email: maskEmail(u.email),
      hasUpiId: !!u.upiId,
      status: u.status,
      createdAt: u.createdAt,
      activeGroups: groups,
      activeSessions: sessions,
      lastSeenAt: lastSeen?.lastSeenAt ?? null,
      tickets,
      accountRequests: requests.map((r) => ({ id: r.id, kind: r.kind, status: r.status, createdAt: r.createdAt, resolvedAt: r.resolvedAt })),
      staffActions: actions.map((a) => ({ action: a.action, reason: a.reason, by: a.staff?.email ?? null, at: a.createdAt })),
    };
  }

  /**
   * Suspension blocks sign-in and revokes sessions. It does not close, waive
   * or move any debt (A03); balances stay exactly as they are.
   */
  async setUserStatus(staff: StaffContext, userId: string, suspend: boolean, reason: string) {
    return this.prisma.$transaction(async (tx) => {
      const [u] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
      if (!u) throw Errors.notFound('USER_NOT_FOUND');
      const from = suspend ? 'ACTIVE' : 'SUSPENDED';
      if (u.status !== from) {
        throw Errors.rule('USER_STATUS', suspend ? 'Only active accounts can be suspended' : 'Only suspended accounts can be reinstated');
      }
      await tx.user.update({ where: { id: userId }, data: { status: suspend ? 'SUSPENDED' : 'ACTIVE', updatedAt: new Date() } });
      let revoked = 0;
      if (suspend) {
        revoked = (await tx.session.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } })).count;
      }
      await staffAudit(tx, staff, {
        action: suspend ? 'USER_SUSPENDED' : 'USER_REINSTATED',
        targetType: 'user',
        targetId: userId,
        reason,
        metadata: { sessionsRevoked: revoked },
      });
      return { status: suspend ? 'SUSPENDED' : 'ACTIVE', sessionsRevoked: revoked };
    });
  }

  async accountRequests(query: Page & { status?: string }) {
    const { take, skip, page, limit } = paging(query);
    const where = query.status ? { status: query.status } : { status: { in: ['PENDING', 'IN_REVIEW'] } };
    const [rows, total] = await Promise.all([
      this.prisma.accountRequest.findMany({ where, orderBy: { createdAt: 'asc' }, take, skip, include: { user: true } }),
      this.prisma.accountRequest.count({ where }),
    ]);
    return {
      page,
      limit,
      total,
      items: rows.map((r) => ({
        id: r.id,
        kind: r.kind,
        status: r.status,
        reason: r.reason,
        createdAt: r.createdAt,
        resolvedAt: r.resolvedAt,
        user: { id: r.userId, displayName: r.user.displayName, email: maskEmail(r.user.email), status: r.user.status },
      })),
    };
  }

  /**
   * Tracks a data-copy or deletion request through review (BR-38). Completing
   * a DELETE request erases the account (see eraseUser): refused while the
   * person still has balances, claims, disputes or owns a group, so no debt is
   * ever waived. Stored files and the Firebase sign-in account are removed
   * after the transaction commits.
   */
  async updateAccountRequest(staff: StaffContext, id: string, status: 'IN_REVIEW' | 'COMPLETED' | 'REJECTED', reason: string) {
    const allowed: Record<string, string[]> = { PENDING: ['IN_REVIEW', 'REJECTED'], IN_REVIEW: ['COMPLETED', 'REJECTED'] };
    const result = await this.prisma.$transaction(async (tx) => {
      const [r] = await tx.$queryRaw<{ status: string; user_id: string; kind: string }[]>`
        SELECT status, user_id, kind FROM account_requests WHERE id = ${id}::uuid FOR UPDATE`;
      if (!r) throw Errors.notFound('REQUEST_NOT_FOUND');
      if (!allowed[r.status]?.includes(status)) throw Errors.rule('REQUEST_STATUS', `A ${r.status.toLowerCase()} request cannot become ${status.toLowerCase()}`);
      const erase = r.kind === 'DELETE' && status === 'COMPLETED';
      const erased = erase ? await eraseUser(tx, r.user_id) : null;
      const done = status !== 'IN_REVIEW';
      await tx.accountRequest.update({ where: { id }, data: { status, ...(done ? { resolvedAt: new Date(), reason } : {}) } });
      // An erased account has no inbox or devices left to tell.
      if (!erase) {
        await outbox(tx, {
          eventType: 'ACCOUNT_REQUEST_UPDATED',
          dedupeKey: `account-request:${id}:${status}`,
          payload: { requestId: id, ownerId: r.user_id, kind: r.kind, status },
        });
      }
      await staffAudit(tx, staff, {
        action: erase ? 'ACCOUNT_ERASED' : `ACCOUNT_REQUEST_${status}`,
        targetType: 'account_request',
        targetId: id,
        reason,
        metadata: { kind: r.kind, ...(erased ? { userId: r.user_id, files: erased.objectKeys.length } : {}) },
      });
      return { status, erased };
    });
    if (!result.erased) return { status: result.status };
    // After commit: failures here leave nothing personal readable (the rows are
    // gone and the account cannot sign in), so log and report them for a retry by hand.
    let filesDeleted = 0;
    for (const key of result.erased.objectKeys) {
      try {
        await this.storage.delete(key);
        filesDeleted++;
      } catch (e) {
        this.logger.warn(`Erasure: file delete failed for request ${id}: ${String(e)}`);
      }
    }
    let signInAccountDeleted = true;
    try {
      await this.firebase.deleteUser(result.erased.firebaseUid);
    } catch (e) {
      signInAccountDeleted = false;
      this.logger.warn(`Erasure: Firebase account delete failed for request ${id}: ${String(e)}`);
    }
    return { status: result.status, erased: true, filesDeleted, filesFailed: result.erased.objectKeys.length - filesDeleted, signInAccountDeleted };
  }

  // ---- A04 groups ----

  async groups(query: Page & { q?: string; status?: string; flagged?: boolean }) {
    const { take, skip, page, limit } = paging(query);
    const q = query.q?.trim();
    const mismatched = query.flagged ? await this.mismatchedScopes() : [];
    const where: Prisma.ScopeWhereInput = {
      kind: 'GROUP',
      ...(query.status ? { status: query.status } : {}),
      ...(q ? (UUID.test(q) ? { id: q } : { group: { name: { contains: q, mode: 'insensitive' as const } } }) : {}),
      ...(query.flagged
        ? { OR: [{ status: 'FROZEN' }, { disputes: { some: { status: 'OPEN' } } }, { id: { in: mismatched } }] }
        : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.scope.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        take,
        skip,
        include: {
          group: { select: { name: true, groupType: true } },
          _count: { select: { memberships: { where: { status: 'ACTIVE' } }, disputes: { where: { status: 'OPEN' } } } },
        },
      }),
      this.prisma.scope.count({ where }),
    ]);
    const bad = new Set(query.flagged ? mismatched : await this.mismatchedScopes(rows.map((s) => s.id)));
    return {
      page,
      limit,
      total,
      items: rows.map((s) => ({
        id: s.id,
        name: s.group?.name ?? null,
        type: s.group?.groupType ?? null,
        status: s.status,
        members: s._count.memberships,
        openDisputes: s._count.disputes,
        balanceMismatch: bad.has(s.id),
        revision: s.revision,
        createdAt: s.createdAt,
      })),
    };
  }

  /**
   * Freezing stops all writes in a scope while operations reconcile it
   * (TDD §9: ledger mismatch). History and balances are untouched.
   */
  async setScopeFrozen(staff: StaffContext, scopeId: string, freeze: boolean, reason: string) {
    return this.prisma.$transaction(async (tx) => {
      const scope = await lockScope(tx, scopeId);
      const from = freeze ? 'ACTIVE' : 'FROZEN';
      if (scope.status !== from) throw Errors.rule('SCOPE_STATUS', freeze ? 'Only active groups can be frozen' : 'This group is not frozen');
      await tx.scope.update({ where: { id: scopeId }, data: { status: freeze ? 'FROZEN' : 'ACTIVE' } });
      const revision = await bumpScope(tx, scopeId, { type: freeze ? 'SCOPE_FROZEN' : 'SCOPE_UNFROZEN' });
      await outbox(tx, {
        scopeId,
        eventType: freeze ? 'SCOPE_FROZEN' : 'SCOPE_UNFROZEN',
        dedupeKey: `scope-frozen:${scopeId}:${revision}`,
        payload: { scopeId },
      });
      await staffAudit(tx, staff, { action: freeze ? 'SCOPE_FROZEN' : 'SCOPE_UNFROZEN', targetType: 'scope', targetId: scopeId, reason });
      return { status: freeze ? 'FROZEN' : 'ACTIVE', revision };
    });
  }

  private async mismatchedScopes(ids?: string[]): Promise<string[]> {
    if (ids && !ids.length) return [];
    const rows = ids
      ? await this.prisma.$queryRaw<{ scope_id: string }[]>`
          SELECT DISTINCT scope_id FROM balance_mismatches WHERE scope_id = ANY(${ids}::uuid[])`
      : await this.prisma.$queryRaw<{ scope_id: string }[]>`SELECT DISTINCT scope_id FROM balance_mismatches LIMIT 1000`;
    return rows.map((r) => r.scope_id);
  }

  // ---- A06 jobs and notifications ----

  async jobs(query: Page & { status?: string; kind?: string }) {
    const { take, skip, page, limit } = paging(query);
    const where: Prisma.JobWhereInput = { ...(query.status ? { status: query.status } : {}), ...(query.kind ? { kind: query.kind } : {}) };
    const [rows, total, kinds] = await Promise.all([
      this.prisma.job.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], take, skip }),
      this.prisma.job.count({ where }),
      this.prisma.$queryRaw<{ kind: string; status: string; n: number }[]>`
        SELECT kind, status, count(*)::int AS n FROM jobs WHERE created_at > now() - interval '1 day' GROUP BY kind, status ORDER BY kind, status`,
    ]);
    return {
      page,
      limit,
      total,
      last24h: kinds,
      // Payloads hold record IDs only, but they are not needed to operate the queue, so they are left out.
      items: rows.map((j) => ({
        id: j.id,
        kind: j.kind,
        status: j.status,
        attempts: j.attempts,
        lastError: j.lastError,
        availableAt: j.availableAt,
        createdAt: j.createdAt,
      })),
    };
  }

  /**
   * Re-queues a dead job. Safe to repeat: every handler is idempotent
   * (occurrences are unique per schedule and date, pushes dedupe per device,
   * exports re-check state), so a retry never posts money twice.
   */
  async retryJob(staff: StaffContext, jobId: string, reason: string) {
    return this.prisma.$transaction(async (tx) => {
      const { count } = await tx.job.updateMany({
        where: { id: jobId, status: 'FAILED' },
        data: { status: 'QUEUED', attempts: 0, availableAt: new Date(), leaseUntil: null, leaseToken: null },
      });
      if (!count) {
        const exists = await tx.job.findUnique({ where: { id: jobId }, select: { status: true } });
        if (!exists) throw Errors.notFound('JOB_NOT_FOUND');
        throw Errors.rule('JOB_NOT_FAILED', 'Only failed jobs can be retried');
      }
      await staffAudit(tx, staff, { action: 'JOB_RETRIED', targetType: 'job', targetId: jobId, reason });
      return { status: 'QUEUED' };
    });
  }

  /** Notification health without content: counts by kind and delivery status. */
  async notificationStats(from?: string, to?: string) {
    const r = utcRange(from, to);
    const [byKind, deliveries, errors] = await Promise.all([
      this.prisma.$queryRaw<{ kind: string; n: number }[]>`
        SELECT kind, count(*)::int AS n FROM notifications WHERE created_at >= ${r.from} AND created_at < ${r.to} GROUP BY kind ORDER BY n DESC`,
      this.prisma.$queryRaw<{ status: string; n: number }[]>`
        SELECT d.status, count(*)::int AS n FROM push_deliveries d JOIN notifications n ON n.id = d.notification_id
        WHERE n.created_at >= ${r.from} AND n.created_at < ${r.to} GROUP BY d.status`,
      this.prisma.$queryRaw<{ error: string; n: number }[]>`
        SELECT coalesce(d.last_error, 'unknown') AS error, count(*)::int AS n FROM push_deliveries d
        JOIN notifications n ON n.id = d.notification_id
        WHERE d.status = 'FAILED' AND n.created_at >= ${r.from} AND n.created_at < ${r.to}
        GROUP BY 1 ORDER BY n DESC LIMIT 10`,
    ]);
    return { range: { from: r.from.toISOString(), to: r.to.toISOString() }, byKind, deliveries, topErrors: errors };
  }

  // ---- A07 feature flags ----

  async flags() {
    const rows = await this.prisma.featureFlag.findMany({ include: { updatedBy: { select: { email: true } } } });
    const byCode = new Map(rows.map((r) => [r.code, r]));
    const entry = (code: string, description: string, kind: 'KILL_SWITCH' | 'DEFERRED') => {
      const r = byCode.get(code);
      return {
        code,
        description,
        kind,
        enabled: kind === 'DEFERRED' ? false : (r?.enabled ?? false),
        locked: kind === 'DEFERRED',
        updatedAt: r?.updatedAt ?? null,
        updatedBy: r?.updatedBy.email ?? null,
      };
    };
    return [
      ...Object.entries(KILL_SWITCHES).map(([c, d]) => entry(c, d, 'KILL_SWITCH')),
      ...Object.entries(DEFERRED_FLAGS).map(([c, d]) => entry(c, d, 'DEFERRED')),
    ];
  }

  async setFlag(staff: StaffContext, code: string, enabled: boolean, reason: string) {
    if (isDeferred(code)) throw Errors.rule('FLAG_DEFERRED', 'This feature is out of MVP scope and cannot be turned on');
    if (!isKillSwitch(code)) throw Errors.notFound('FLAG_NOT_FOUND');
    return this.prisma.$transaction(async (tx) => {
      const flag = await tx.featureFlag.upsert({
        where: { code },
        create: { code, enabled, updatedById: staff.staffId },
        update: { enabled, updatedById: staff.staffId, updatedAt: new Date() },
      });
      await staffAudit(tx, staff, { action: 'FLAG_CHANGED', targetType: 'feature_flag', targetId: flag.id, reason, metadata: { code, enabled } });
      return { code, enabled };
    });
  }

  // ---- A08 audit ----

  private auditWhere(f: AuditFilter): Prisma.AuditEntryWhereInput {
    const r = f.from || f.to ? utcRange(f.from, f.to) : null;
    return {
      ...(f.actor === 'staff' ? { staffId: { not: null } } : f.actor === 'user' ? { userId: { not: null } } : f.actor === 'system' ? { staffId: null, userId: null } : {}),
      ...(f.staffId ? { staffId: f.staffId } : {}),
      ...(f.userId ? { userId: f.userId } : {}),
      ...(f.action ? { action: f.action } : {}),
      ...(f.targetId ? { targetId: f.targetId } : {}),
      ...(r ? { createdAt: { gte: r.from, lt: r.to } } : {}),
    };
  }

  async audit(f: AuditFilter & Page) {
    const { take, skip, page, limit } = paging(f);
    const where = this.auditWhere(f);
    const [rows, total] = await Promise.all([
      this.prisma.auditEntry.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take,
        skip,
        include: { staff: { select: { email: true } }, user: { select: { displayName: true } } },
      }),
      this.prisma.auditEntry.count({ where }),
    ]);
    return { page, limit, total, items: rows.map(auditRow) };
  }

  /** Authorized export (A08). The export itself is audited, with the filters used. */
  async exportAudit(staff: StaffContext, f: AuditFilter, reason: string): Promise<Buffer> {
    const rows = await this.prisma.auditEntry.findMany({
      where: this.auditWhere(f),
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 10_000,
      include: { staff: { select: { email: true } }, user: { select: { displayName: true } } },
    });
    await staffAudit(this.prisma, staff, {
      action: 'AUDIT_EXPORTED',
      targetType: 'audit',
      reason,
      metadata: { filters: JSON.parse(JSON.stringify(f)) as Prisma.InputJsonObject, rows: rows.length },
    });
    return toCsv(
      ['time_utc', 'actor_type', 'actor', 'action', 'target_type', 'target_id', 'reason', 'request_id'],
      rows.map(auditRow).map((a) => [
        raw(a.createdAt.toISOString()),
        raw(a.actor.type),
        text(a.actor.label),
        text(a.action),
        text(a.targetType),
        raw(a.targetId ?? ''),
        text(a.reason),
        text(a.requestId),
      ]),
    );
  }
}

export interface AuditFilter {
  actor?: 'staff' | 'user' | 'system';
  staffId?: string;
  userId?: string;
  action?: string;
  targetId?: string;
  from?: string;
  to?: string;
}

function auditRow(a: Prisma.AuditEntryGetPayload<{ include: { staff: { select: { email: true } }; user: { select: { displayName: true } } } }>) {
  return {
    id: a.id,
    createdAt: a.createdAt,
    actor: a.staffId
      ? { type: 'staff' as const, id: a.staffId, label: a.staff?.email ?? 'staff' }
      : a.userId
        ? { type: 'user' as const, id: a.userId, label: a.user?.displayName ?? 'user' }
        : { type: 'system' as const, id: null, label: 'system' },
    action: a.action,
    targetType: a.targetType,
    targetId: a.targetId,
    reason: a.reason,
    requestId: a.requestId,
    metadata: a.metadata,
  };
}
