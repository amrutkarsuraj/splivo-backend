import { Injectable } from '@nestjs/common';
import { greedyMatch, type NetVector } from '../../common/money/ledger.js';
import { Errors } from '../../common/http/errors.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { requireMember } from '../../common/scope/scope.helpers.js';
import { displayNameOf } from '../groups/groups.service.js';

@Injectable()
export class ScopesService {
  constructor(private readonly prisma: PrismaService) {}

  /** Group or direct scope summary for forms (M16): title, members, write access. */
  async summary(userId: string, scopeId: string) {
    const me = await requireMember(this.prisma, scopeId, userId);
    const scope = await this.prisma.scope.findUniqueOrThrow({
      where: { id: scopeId },
      include: {
        group: true,
        friendship: true,
        memberships: { where: { status: 'ACTIVE' }, include: { user: true }, orderBy: { joinedAt: 'asc' } },
      },
    });
    const other = scope.memberships.find((m) => m.userId !== userId);
    const title = scope.kind === 'GROUP' ? scope.group!.name : other ? displayNameOf(other.user) : 'Direct';
    return {
      scopeId: scope.id,
      kind: scope.kind,
      title,
      status: scope.status,
      revision: scope.revision,
      simplifyDebts: scope.simplifyDebts,
      myMembershipId: me.id,
      myRole: me.role,
      canPost: scope.status === 'ACTIVE' && (scope.kind === 'GROUP' || scope.friendship?.status === 'ACTIVE'),
      members: scope.memberships.map((m) => ({
        membershipId: m.id, userId: m.userId, displayName: displayNameOf(m.user), isMe: m.userId === userId,
      })),
    };
  }

  /**
   * M24 / BR-21 – BR-23: confirmed balances with their explanation
   * (paid − consumed + repaid − received = net) and suggested payments.
   * Suggestions are derived and never posted.
   */
  async balances(userId: string, scopeId: string) {
    await requireMember(this.prisma, scopeId, userId);
    const scope = await this.prisma.scope.findUniqueOrThrow({
      where: { id: scopeId },
      include: { memberships: { include: { user: true, balances: true }, orderBy: { joinedAt: 'asc' } } },
    });

    const paid = await this.prisma.$queryRaw<{ member_id: string; total: bigint }[]>`
      SELECT p.member_id, sum(p.paid_paise)::bigint AS total
      FROM active_expense_versions v JOIN expense_payers p ON p.version_id = v.id
      WHERE v.scope_id = ${scopeId}::uuid GROUP BY p.member_id`;
    const consumed = await this.prisma.$queryRaw<{ member_id: string; total: bigint }[]>`
      SELECT s.member_id, sum(s.share_paise)::bigint AS total
      FROM active_expense_versions v JOIN expense_shares s ON s.version_id = v.id
      WHERE v.scope_id = ${scopeId}::uuid GROUP BY s.member_id`;
    const settled = await this.prisma.$queryRaw<{ member_id: string; sent: bigint; received: bigint }[]>`
      SELECT le.member_id,
             coalesce(sum(le.delta_paise) FILTER (WHERE le.delta_paise > 0), 0)::bigint AS sent,
             coalesce(-sum(le.delta_paise) FILTER (WHERE le.delta_paise < 0), 0)::bigint AS received
      FROM ledger_events e JOIN ledger_entries le ON le.event_id = e.id
      WHERE e.scope_id = ${scopeId}::uuid AND e.kind = 'SETTLEMENT'
        AND NOT EXISTS (SELECT 1 FROM ledger_events r WHERE r.reverses_event_id = e.id)
      GROUP BY le.member_id`;

    const get = (rows: { member_id: string; total: bigint }[], id: string) => rows.find((r) => r.member_id === id)?.total ?? 0n;
    const names = new Map(scope.memberships.map((m) => [m.id, displayNameOf(m.user)]));
    const net: NetVector = new Map();
    for (const m of scope.memberships) {
      const n = m.balances[0]?.netPaise ?? 0n;
      if (n !== 0n) net.set(m.id, n);
    }

    const suggestions = scope.simplifyDebts
      ? greedyMatch(net)
      : (await this.prisma.obligationEdge.findMany({ where: { scopeId } })).map((e) => ({
          debtorId: e.debtorId, creditorId: e.creditorId, amountPaise: e.amountPaise,
        }));

    const members = scope.memberships
      .map((m) => {
        const s = settled.find((r) => r.member_id === m.id);
        return {
          membershipId: m.id,
          displayName: names.get(m.id)!,
          isMe: m.userId === userId,
          status: m.status,
          paidPaise: get(paid, m.id).toString(),
          consumedPaise: get(consumed, m.id).toString(),
          repaidPaise: (s?.sent ?? 0n).toString(),
          receivedPaise: (s?.received ?? 0n).toString(),
          netPaise: (m.balances[0]?.netPaise ?? 0n).toString(),
        };
      })
      .filter((m) => m.status === 'ACTIVE' || m.netPaise !== '0');

    // M24: pending claims are shown beside balances, never folded into them (BR-27).
    const open = await this.prisma.settlementClaim.findMany({
      where: { scopeId, status: { in: ['PENDING', 'NEEDS_REVIEW'] } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });

    return {
      scopeId,
      revision: scope.revision,
      mode: scope.simplifyDebts ? 'SIMPLIFIED' : 'DIRECT',
      pendingClaims: open.map((c) => ({
        claimId: c.id, status: c.status, amountPaise: c.amountPaise.toString(),
        fromMembershipId: c.debtorId, fromName: names.get(c.debtorId)!,
        toMembershipId: c.creditorId, toName: names.get(c.creditorId)!,
      })),
      allSettled: net.size === 0 && suggestions.length === 0,
      members,
      suggestions: suggestions.map((e) => ({
        fromMembershipId: e.debtorId, fromName: names.get(e.debtorId)!,
        toMembershipId: e.creditorId, toName: names.get(e.creditorId)!,
        amountPaise: e.amountPaise.toString(),
      })),
    };
  }

  async categories(kind: 'shared' | 'personal') {
    const rows = await this.prisma.category.findMany({
      where: { active: true, kind: { in: kind === 'shared' ? ['SHARED', 'BOTH'] : ['PERSONAL', 'BOTH'] } },
      orderBy: { label: 'asc' },
    });
    if (rows.length === 0) throw Errors.notFound('CATEGORIES_NOT_SEEDED', 'Categories are not set up');
    // "Other" last; it is the default (BR-13).
    return rows
      .sort((a, b) => (a.code === 'other' ? 1 : b.code === 'other' ? -1 : 0))
      .map((c) => ({ id: c.id, code: c.code, label: c.label }));
  }
}
