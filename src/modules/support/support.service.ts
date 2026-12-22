import { Injectable } from '@nestjs/common';
import { audit, outbox } from '../../common/audit/audit.js';
import type { AuthContext } from '../../common/auth/auth.types.js';
import { Errors, isUniqueViolation } from '../../common/http/errors.js';
import type { Actor } from '../../common/http/request-context.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { requireMember, type Tx } from '../../common/scope/scope.helpers.js';
import { disputeParties } from '../admin/admin-support.service.js';

const MAX_OPEN_TICKETS = 5;
/** Deleting an account needs a sign-in from the last 5 minutes (M45). */
const REAUTH_SECONDS = 300;

/**
 * M45 (sessions, data requests) and M46 (help and disputes). Support
 * facilitates: opening a dispute never changes a balance (BR-39).
 */
@Injectable()
export class SupportService {
  constructor(private readonly prisma: PrismaService) {}

  // ---- M46 tickets ----

  async createTicket(actor: Actor, dto: { subject: string; body: string; scopeId?: string }) {
    return this.prisma.$transaction(async (tx) => {
      if (dto.scopeId) await requireMember(tx, dto.scopeId, actor.userId);
      await this.limitOpen(tx, actor.userId);
      const t = await tx.ticket.create({
        data: {
          ownerId: actor.userId,
          scopeId: dto.scopeId,
          subject: dto.subject.trim(),
          messages: { create: { userId: actor.userId, body: dto.body.trim() } },
        },
      });
      await audit(tx, actor, { action: 'TICKET_OPENED', targetType: 'ticket', targetId: t.id });
      return { id: t.id, status: t.status };
    });
  }

  async tickets(userId: string) {
    const rows = await this.prisma.ticket.findMany({
      where: { ownerId: userId },
      orderBy: { updatedAt: 'desc' },
      take: 100,
      include: { dispute: { select: { status: true, expenseId: true } } },
    });
    return rows.map((t) => ({
      id: t.id,
      subject: t.subject,
      status: t.status,
      scopeId: t.scopeId,
      dispute: t.dispute ? { status: t.dispute.status, record: t.dispute.expenseId ? 'expense' : 'settlement' } : null,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
    }));
  }

  /** Owner only; anyone else gets 404. Staff appear as "Splivo support", never by name. */
  async ticket(userId: string, ticketId: string) {
    const t = await this.prisma.ticket.findFirst({
      where: { id: ticketId, ownerId: userId },
      include: { dispute: true, messages: { orderBy: { createdAt: 'asc' } } },
    });
    if (!t) throw Errors.notFound('TICKET_NOT_FOUND');
    return {
      id: t.id,
      subject: t.subject,
      status: t.status,
      scopeId: t.scopeId,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
      dispute: t.dispute
        ? {
            status: t.dispute.status,
            record: t.dispute.expenseId ? 'expense' : 'settlement',
            recordId: t.dispute.expenseId ?? t.dispute.claimId,
            reason: t.dispute.reason,
            resolvedAt: t.dispute.resolvedAt,
          }
        : null,
      messages: t.messages.map((m) => ({
        id: m.id,
        from: m.staffId ? 'support' : 'me',
        body: m.body,
        createdAt: m.createdAt,
      })),
    };
  }

  async reply(actor: Actor, ticketId: string, body: string) {
    return this.prisma.$transaction(async (tx) => {
      const [t] = await tx.$queryRaw<{ status: string }[]>`
        SELECT status FROM tickets WHERE id = ${ticketId}::uuid AND owner_id = ${actor.userId}::uuid FOR UPDATE`;
      if (!t) throw Errors.notFound('TICKET_NOT_FOUND');
      if (t.status === 'CLOSED') throw Errors.rule('TICKET_CLOSED', 'This ticket is closed. Open a new one if you still need help.');
      const m = await tx.ticketMessage.create({ data: { ticketId, userId: actor.userId, body: body.trim() } });
      // A reply on a resolved ticket reopens it for support.
      await tx.ticket.update({ where: { id: ticketId }, data: { status: t.status === 'RESOLVED' ? 'OPEN' : t.status, updatedAt: new Date() } });
      return { id: m.id, createdAt: m.createdAt };
    });
  }

  /**
   * BR-39 / M46: only someone involved in the record can dispute it (creator,
   * payer or participant of an expense; either side of a settlement). One open
   * dispute per record. The counterpart is told; no balance changes.
   */
  async raiseDispute(actor: Actor, dto: { scopeId: string; expenseId?: string; claimId?: string; reason: string }) {
    if (!dto.expenseId === !dto.claimId) throw Errors.badRequest('DISPUTE_TARGET', 'Choose either an expense or a settlement');
    try {
      return await this.prisma.$transaction(async (tx) => {
        await requireMember(tx, dto.scopeId, actor.userId);
        const exists = dto.expenseId
          ? await tx.expense.findFirst({ where: { id: dto.expenseId, scopeId: dto.scopeId }, select: { id: true } })
          : await tx.settlementClaim.findFirst({ where: { id: dto.claimId, scopeId: dto.scopeId }, select: { id: true } });
        if (!exists) throw Errors.notFound('RECORD_NOT_FOUND');
        const target = { scopeId: dto.scopeId, expenseId: dto.expenseId ?? null, claimId: dto.claimId ?? null };
        const parties = await disputeParties(tx, target);
        if (!parties.includes(actor.userId)) {
          throw Errors.forbidden('NOT_INVOLVED', 'Only people involved in this record can dispute it');
        }
        const open = await tx.dispute.findFirst({
          where: { status: 'OPEN', ...(dto.expenseId ? { expenseId: dto.expenseId } : { claimId: dto.claimId }) },
        });
        if (open) throw this.alreadyOpen();
        await this.limitOpen(tx, actor.userId);

        const what = dto.expenseId ? 'an expense' : 'a settlement';
        const ticket = await tx.ticket.create({
          data: {
            ownerId: actor.userId,
            scopeId: dto.scopeId,
            subject: `Dispute about ${what}`,
            messages: { create: { userId: actor.userId, body: dto.reason.trim() } },
          },
        });
        const dispute = await tx.dispute.create({
          data: { ticketId: ticket.id, raisedById: actor.userId, reason: dto.reason.trim(), ...target },
        });
        await outbox(tx, {
          scopeId: dto.scopeId,
          eventType: 'DISPUTE_OPENED',
          dedupeKey: `dispute-opened:${dispute.id}`,
          payload: { disputeId: dispute.id, actorId: actor.userId, userIds: parties, record: dto.expenseId ? 'expense' : 'settlement', recordId: dto.expenseId ?? dto.claimId! },
        });
        await audit(tx, actor, { action: 'DISPUTE_OPENED', targetType: 'dispute', targetId: dispute.id, metadata: { ticketId: ticket.id } });
        return { ticketId: ticket.id, disputeId: dispute.id, status: 'OPEN' };
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw this.alreadyOpen();
      throw e;
    }
  }

  private alreadyOpen() {
    return Errors.conflict('DISPUTE_EXISTS', 'There is already an open dispute about this record');
  }

  private async limitOpen(tx: Tx, userId: string) {
    const open = await tx.ticket.count({ where: { ownerId: userId, status: { in: ['OPEN', 'IN_PROGRESS'] } } });
    if (open >= MAX_OPEN_TICKETS) throw Errors.tooMany('TOO_MANY_TICKETS', 'You have several open tickets. Wait for a reply before opening another.');
  }

  // ---- M45 sessions ----

  async sessions(userId: string, deviceId: string | null) {
    const rows = await this.prisma.session.findMany({
      where: { userId, revokedAt: null },
      orderBy: { lastSeenAt: 'desc' },
      include: { deviceTokens: { where: { disabledAt: null }, select: { platform: true }, take: 1 } },
    });
    return rows.map((s) => ({
      id: s.id,
      current: !!deviceId && s.deviceId === deviceId,
      platform: s.deviceTokens[0]?.platform ?? null,
      createdAt: s.createdAt,
      lastSeenAt: s.lastSeenAt,
    }));
  }

  /** Signs a device out: its requests are refused until it signs in again, and it gets no pushes. */
  async revokeSession(actor: Actor, sessionId: string) {
    return this.prisma.$transaction(async (tx) => {
      const s = await tx.session.findFirst({ where: { id: sessionId, userId: actor.userId } });
      if (!s) throw Errors.notFound('SESSION_NOT_FOUND');
      if (!s.revokedAt) {
        await tx.session.update({ where: { id: sessionId }, data: { revokedAt: new Date() } });
        await tx.deviceToken.updateMany({ where: { sessionId, disabledAt: null }, data: { disabledAt: new Date() } });
        await audit(tx, actor, { action: 'SESSION_REVOKED', targetType: 'session', targetId: sessionId });
      }
      return { ok: true };
    });
  }

  // ---- M45 data copy and deletion requests ----

  /** What stands in the way of deleting the account (BR-37 / BR-38): nothing is waived silently. */
  async deletionCheck(userId: string) {
    const [balances, claims, disputes] = await Promise.all([
      this.prisma.$queryRaw<{ n: number }[]>`
        SELECT count(DISTINCT b.scope_id)::int AS n FROM scope_balances b
        JOIN memberships m ON m.id = b.member_id WHERE m.user_id = ${userId}::uuid AND b.net_paise <> 0`,
      this.prisma.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM settlement_claims c
        JOIN memberships d ON d.id = c.debtor_id JOIN memberships k ON k.id = c.creditor_id
        WHERE c.status IN ('INITIATED','PENDING','NEEDS_REVIEW') AND (d.user_id = ${userId}::uuid OR k.user_id = ${userId}::uuid)`,
      this.prisma.dispute.count({ where: { status: 'OPEN', raisedById: userId } }),
    ]);
    const outstandingScopes = balances[0]?.n ?? 0;
    const pendingSettlements = claims[0]?.n ?? 0;
    return {
      outstandingScopes,
      pendingSettlements,
      openDisputes: disputes,
      canRequest: true,
      note:
        'Shared expenses and settlements stay in your groups with your name minimised. Debts are not cancelled by deleting your account; unsettled amounts are reviewed by support.',
    };
  }

  async accountRequests(userId: string) {
    const rows = await this.prisma.accountRequest.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 20 });
    return rows.map((r) => ({ id: r.id, kind: r.kind, status: r.status, reason: r.reason, createdAt: r.createdAt, resolvedAt: r.resolvedAt }));
  }

  async requestAccountAction(actor: Actor, auth: AuthContext, kind: 'EXPORT' | 'DELETE') {
    if (kind === 'DELETE') {
      const authAt = Number(auth.token.auth_time ?? 0);
      if (Date.now() / 1000 - authAt > REAUTH_SECONDS) {
        // 403, not 401: the session is fine, this one action needs a fresh sign-in.
        throw Errors.forbidden('REAUTH_REQUIRED', 'Sign in again to confirm it is you');
      }
    }
    return this.prisma.$transaction(async (tx) => {
      const open = await tx.accountRequest.findFirst({ where: { userId: actor.userId, kind, status: { in: ['PENDING', 'IN_REVIEW'] } } });
      if (open) throw Errors.conflict('REQUEST_EXISTS', 'You already have a request like this in progress', { requestId: open.id });
      const r = await tx.accountRequest.create({ data: { userId: actor.userId, kind } });
      await audit(tx, actor, { action: `ACCOUNT_${kind}_REQUESTED`, targetType: 'account_request', targetId: r.id });
      return { id: r.id, kind: r.kind, status: r.status, createdAt: r.createdAt };
    });
  }
}
