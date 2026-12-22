import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { outbox } from '../../common/audit/audit.js';
import { Errors } from '../../common/http/errors.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import type { Tx } from '../../common/scope/scope.helpers.js';
import type { Page } from './admin-ops.service.js';
import { maskEmail } from './staff-crypto.js';
import { staffAudit, type StaffContext } from './staff-guard.js';

const paging = (p: Page) => {
  const limit = Math.min(Math.max(p.limit ?? 25, 1), 100);
  const page = Math.max(p.page ?? 1, 1);
  return { take: limit, skip: (page - 1) * limit, page, limit };
};

/**
 * A05 support and disputes. Staff facilitate: they reply, assign and record
 * an outcome. They never confirm a payment for a receiver, edit a balance or
 * post a correction; agreed corrections are made by the people involved
 * through the normal edit / reversal flows (BR-35, BR-39).
 */
@Injectable()
export class AdminSupportService {
  constructor(private readonly prisma: PrismaService) {}

  async tickets(staff: StaffContext, query: Page & { status?: string; assigned?: 'me' | 'none' | 'any'; disputes?: boolean }) {
    const { take, skip, page, limit } = paging(query);
    const where: Prisma.TicketWhereInput = {
      ...(query.status ? { status: query.status } : { status: { in: ['OPEN', 'IN_PROGRESS'] } }),
      ...(query.assigned === 'me' ? { assignedStaffId: staff.staffId } : query.assigned === 'none' ? { assignedStaffId: null } : {}),
      ...(query.disputes ? { dispute: { isNot: null } } : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.ticket.findMany({
        where,
        orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
        take,
        skip,
        include: {
          owner: { select: { displayName: true } },
          assignedStaff: { select: { email: true } },
          dispute: { select: { status: true, expenseId: true, claimId: true } },
          _count: { select: { messages: true } },
        },
      }),
      this.prisma.ticket.count({ where }),
    ]);
    return {
      page,
      limit,
      total,
      items: rows.map((t) => ({
        id: t.id,
        subject: t.subject,
        status: t.status,
        owner: t.owner.displayName,
        assignedTo: t.assignedStaff?.email ?? null,
        dispute: t.dispute ? { status: t.dispute.status, record: t.dispute.expenseId ? 'expense' : 'settlement' } : null,
        messages: t._count.messages,
        createdAt: t.createdAt,
        updatedAt: t.updatedAt,
      })),
    };
  }

  /** Ticket thread. Opening it is logged (A05 "log access"). */
  async ticket(staff: StaffContext, ticketId: string) {
    const t = await this.prisma.ticket.findUnique({
      where: { id: ticketId },
      include: {
        owner: true,
        assignedStaff: { select: { id: true, email: true } },
        dispute: { include: { raisedBy: { select: { displayName: true } } } },
        messages: { orderBy: { createdAt: 'asc' }, include: { staff: { select: { email: true } } } },
        _count: { select: { attachments: true } },
      },
    });
    if (!t) throw Errors.notFound('TICKET_NOT_FOUND');
    await staffAudit(this.prisma, staff, { action: 'TICKET_VIEWED', targetType: 'ticket', targetId: ticketId });
    return {
      id: t.id,
      subject: t.subject,
      status: t.status,
      scopeId: t.scopeId,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
      owner: { id: t.ownerId, displayName: t.owner.displayName, email: maskEmail(t.owner.email), status: t.owner.status },
      assignedTo: t.assignedStaff,
      attachments: t._count.attachments,
      dispute: t.dispute
        ? {
            id: t.dispute.id,
            status: t.dispute.status,
            record: t.dispute.expenseId ? 'expense' : 'settlement',
            recordId: t.dispute.expenseId ?? t.dispute.claimId,
            reason: t.dispute.reason,
            raisedBy: t.dispute.raisedBy.displayName,
            createdAt: t.dispute.createdAt,
            resolvedAt: t.dispute.resolvedAt,
          }
        : null,
      messages: t.messages.map((m) => ({
        id: m.id,
        from: m.staffId ? 'staff' : 'user',
        staff: m.staff?.email ?? null,
        body: m.body,
        createdAt: m.createdAt,
      })),
    };
  }

  /**
   * The disputed record, and only that record (A04 / A05): needs a reason,
   * is audited, and redacts proof files, payment references and notes.
   */
  async caseView(staff: StaffContext, ticketId: string, reason: string) {
    const dispute = await this.prisma.dispute.findUnique({ where: { ticketId } });
    if (!dispute) throw Errors.rule('NO_CASE', 'Only tickets that are disputes have a case record');
    const scope = await this.prisma.scope.findUniqueOrThrow({
      where: { id: dispute.scopeId },
      include: { group: { select: { name: true } }, memberships: { include: { user: { select: { displayName: true, status: true } } } } },
    });
    const who = (memberId: string) => {
      const m = scope.memberships.find((x) => x.id === memberId);
      if (!m) return 'Former member';
      return m.user.status === 'ANONYMIZED' ? 'Deleted user' : m.user.displayName;
    };

    let record: Record<string, unknown>;
    if (dispute.expenseId) {
      const e = await this.prisma.expense.findUniqueOrThrow({
        where: { id: dispute.expenseId },
        include: {
          versions: {
            orderBy: { versionNo: 'asc' },
            include: { payers: true, shares: true, category: { select: { code: true } }, _count: { select: { attachments: true } } },
          },
        },
      });
      const current = e.versions[e.versions.length - 1];
      record = {
        type: 'expense',
        id: e.id,
        status: e.status,
        current: {
          versionNo: current.versionNo,
          title: current.title,
          amountPaise: current.amountPaise,
          expenseDate: current.expenseDate.toISOString().slice(0, 10),
          category: current.category.code,
          splitMethod: current.splitMethod,
          hasNotes: !!current.notes,
          payers: current.payers.map((p) => ({ member: who(p.memberId), paidPaise: p.paidPaise })),
          shares: current.shares.map((s) => ({ member: who(s.memberId), sharePaise: s.sharePaise })),
          receipts: current._count.attachments,
        },
        history: e.versions.map((v) => ({ versionNo: v.versionNo, amountPaise: v.amountPaise, reason: v.reason, at: v.createdAt })),
      };
    } else {
      const c = await this.prisma.settlementClaim.findUniqueOrThrow({
        where: { id: dispute.claimId! },
        include: { history: { orderBy: { createdAt: 'asc' } }, _count: { select: { attachments: true } } },
      });
      record = {
        type: 'settlement',
        id: c.id,
        status: c.status,
        from: who(c.debtorId),
        to: who(c.creditorId),
        amountPaise: c.amountPaise,
        method: c.method,
        paidDate: c.paidDate?.toISOString().slice(0, 10) ?? null,
        hasPaymentReference: !!c.paymentReference,
        proofs: c._count.attachments,
        history: c.history.map((h) => ({ from: h.fromStatus, to: h.toStatus, reason: h.reason, at: h.createdAt })),
      };
    }
    await staffAudit(this.prisma, staff, {
      action: 'CASE_VIEWED',
      targetType: dispute.expenseId ? 'expense' : 'settlement_claim',
      targetId: dispute.expenseId ?? dispute.claimId,
      reason,
      metadata: { ticketId, disputeId: dispute.id, scopeId: dispute.scopeId },
    });
    return {
      scope: { id: scope.id, kind: scope.kind, name: scope.group?.name ?? null, status: scope.status },
      record,
      redacted: ['receipt and proof files', 'payment references', 'notes'],
    };
  }

  async assign(staff: StaffContext, ticketId: string, staffId: string | undefined) {
    const assignee = staffId ?? staff.staffId;
    return this.prisma.$transaction(async (tx) => {
      const t = await this.lockTicket(tx, ticketId);
      if (t.status === 'CLOSED') throw Errors.rule('TICKET_CLOSED', 'This ticket is closed');
      const target = await tx.staff.findUnique({ where: { id: assignee }, include: { roles: { include: { role: true } } } });
      const canWork = target?.status === 'ACTIVE' && target.roles.some((r) => (r.role.permissions as string[]).includes('tickets.write'));
      if (!canWork) throw Errors.rule('ASSIGNEE_INVALID', 'That staff member cannot work on tickets');
      await tx.ticket.update({
        where: { id: ticketId },
        data: { assignedStaffId: assignee, status: t.status === 'OPEN' ? 'IN_PROGRESS' : t.status, updatedAt: new Date() },
      });
      await staffAudit(tx, staff, { action: 'TICKET_ASSIGNED', targetType: 'ticket', targetId: ticketId, metadata: { assignee } });
      return { assignedTo: assignee };
    });
  }

  async reply(staff: StaffContext, ticketId: string, body: string) {
    return this.prisma.$transaction(async (tx) => {
      const t = await this.lockTicket(tx, ticketId);
      if (t.status === 'CLOSED') throw Errors.rule('TICKET_CLOSED', 'This ticket is closed');
      const m = await tx.ticketMessage.create({ data: { ticketId, staffId: staff.staffId, body } });
      await tx.ticket.update({
        where: { id: ticketId },
        data: { status: t.status === 'OPEN' ? 'IN_PROGRESS' : t.status, updatedAt: new Date() },
      });
      await outbox(tx, {
        eventType: 'SUPPORT_REPLY',
        dedupeKey: `support-reply:${m.id}`,
        payload: { ticketId, ownerId: t.owner_id },
      });
      await staffAudit(tx, staff, { action: 'TICKET_REPLIED', targetType: 'ticket', targetId: ticketId, metadata: { messageId: m.id } });
      return { id: m.id, createdAt: m.createdAt };
    });
  }

  async setStatus(staff: StaffContext, ticketId: string, status: 'IN_PROGRESS' | 'RESOLVED' | 'CLOSED', reason?: string) {
    return this.prisma.$transaction(async (tx) => {
      const t = await this.lockTicket(tx, ticketId);
      if (t.status === 'CLOSED') throw Errors.rule('TICKET_CLOSED', 'This ticket is closed');
      if (status !== 'IN_PROGRESS') {
        const open = await tx.dispute.findFirst({ where: { ticketId, status: 'OPEN' } });
        if (open) throw Errors.rule('DISPUTE_OPEN', 'Record the dispute outcome before resolving the ticket');
      }
      await tx.ticket.update({ where: { id: ticketId }, data: { status, updatedAt: new Date() } });
      if (status === 'RESOLVED') {
        await outbox(tx, { eventType: 'TICKET_RESOLVED', dedupeKey: `ticket-resolved:${ticketId}:${Date.now()}`, payload: { ticketId, ownerId: t.owner_id } });
      }
      await staffAudit(tx, staff, { action: `TICKET_${status}`, targetType: 'ticket', targetId: ticketId, reason });
      return { status };
    });
  }

  /**
   * BR-39: records the outcome only. No balance changes because of a dispute;
   * if the people involved agree a correction, they make it in the app.
   */
  async resolveDispute(staff: StaffContext, ticketId: string, outcome: 'RESOLVED' | 'REJECTED', note: string) {
    return this.prisma.$transaction(async (tx) => {
      const t = await this.lockTicket(tx, ticketId);
      const d = await tx.dispute.findUnique({ where: { ticketId } });
      if (!d) throw Errors.notFound('DISPUTE_NOT_FOUND');
      if (d.status !== 'OPEN') throw Errors.rule('DISPUTE_CLOSED', 'This dispute already has an outcome');
      await tx.dispute.update({ where: { id: d.id }, data: { status: outcome, resolvedAt: new Date() } });
      const m = await tx.ticketMessage.create({ data: { ticketId, staffId: staff.staffId, body: note } });
      await tx.ticket.update({ where: { id: ticketId }, data: { status: 'RESOLVED', updatedAt: new Date() } });
      const people = await disputeParties(tx, d);
      await outbox(tx, {
        scopeId: d.scopeId,
        eventType: 'DISPUTE_RESOLVED',
        dedupeKey: `dispute-resolved:${d.id}`,
        payload: { ticketId, disputeId: d.id, outcome, ownerId: t.owner_id, userIds: people },
      });
      await staffAudit(tx, staff, {
        action: outcome === 'RESOLVED' ? 'DISPUTE_RESOLVED' : 'DISPUTE_REJECTED',
        targetType: 'dispute',
        targetId: d.id,
        reason: note,
        metadata: { ticketId, messageId: m.id },
      });
      return { status: outcome, ledgerChanged: false };
    });
  }

  private async lockTicket(tx: Tx, ticketId: string) {
    const [t] = await tx.$queryRaw<{ status: string; owner_id: string }[]>`
      SELECT status, owner_id FROM tickets WHERE id = ${ticketId}::uuid FOR UPDATE`;
    if (!t) throw Errors.notFound('TICKET_NOT_FOUND');
    return t;
  }
}

/** Users directly involved in the disputed record (creator, payers and shares, or the two claim parties). */
export async function disputeParties(tx: Tx, d: { scopeId: string; expenseId: string | null; claimId: string | null }): Promise<string[]> {
  let memberIds: string[] = [];
  const extra: string[] = [];
  if (d.expenseId) {
    const v = await tx.expenseVersion.findFirst({
      where: { expenseId: d.expenseId, scopeId: d.scopeId },
      orderBy: { versionNo: 'desc' },
      include: { payers: true, shares: true, expense: { select: { createdById: true } } },
    });
    if (v) {
      memberIds = [...v.payers.map((p) => p.memberId), ...v.shares.map((s) => s.memberId)];
      extra.push(v.expense.createdById);
    }
  } else if (d.claimId) {
    const c = await tx.settlementClaim.findFirst({ where: { id: d.claimId, scopeId: d.scopeId } });
    if (c) memberIds = [c.debtorId, c.creditorId];
  }
  const members = await tx.membership.findMany({ where: { scopeId: d.scopeId, id: { in: memberIds } }, select: { userId: true } });
  return [...new Set([...members.map((m) => m.userId), ...extra])];
}
