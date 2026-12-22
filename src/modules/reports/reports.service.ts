import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { DEFAULT_TZ, parseRange } from '../../common/dates/local-date.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { requireMember } from '../../common/scope/scope.helpers.js';
import { displayNameOf } from '../groups/groups.service.js';

export const REPORT_MAX_DAYS = 3660;

/** Current versions of active expenses in a scope, by local expense date (BR-45). */
export const activeVersionsSql = (scopeId: string, from: string, to: string) => Prisma.sql`
  SELECT v.* FROM expenses e
  JOIN LATERAL (SELECT * FROM expense_versions WHERE expense_id = e.id ORDER BY version_no DESC LIMIT 1) v ON TRUE
  WHERE e.scope_id = ${scopeId}::uuid AND e.status = 'ACTIVE' AND v.expense_date BETWEEN ${from}::date AND ${to}::date`;

/**
 * M38/M39 group report. Spend = active posted expenses in the date range;
 * reversed and superseded versions are excluded. Repayments are separate, by
 * confirmation date, and never count as spend. Outstanding is all-time (BR-45).
 */
@Injectable()
export class ReportsService {
  constructor(private readonly prisma: PrismaService) {}

  async scopeReport(userId: string, scopeId: string, fromRaw: string, toRaw: string) {
    const me = await requireMember(this.prisma, scopeId, userId);
    const { from, to } = parseRange(fromRaw, toRaw, REPORT_MAX_DAYS);
    const tz = (await this.prisma.preference.findUnique({ where: { userId } }))?.timezone ?? DEFAULT_TZ;
    const cur = activeVersionsSql(scopeId, from, to);

    const [total] = await this.prisma.$queryRaw<{ total: bigint; n: bigint }[]>`
      SELECT COALESCE(SUM(amount_paise), 0)::bigint AS total, COUNT(*)::bigint AS n FROM (${cur}) c`;
    const byCategory = await this.prisma.$queryRaw<{ id: string; code: string; label: string; total: bigint; n: bigint }[]>`
      SELECT cat.id, cat.code, cat.label, SUM(c.amount_paise)::bigint AS total, COUNT(*)::bigint AS n
      FROM (${cur}) c JOIN categories cat ON cat.id = c.category_id
      GROUP BY cat.id, cat.code, cat.label ORDER BY total DESC`;
    const byMonth = await this.prisma.$queryRaw<{ month: string; total: bigint; n: bigint }[]>`
      SELECT to_char(c.expense_date, 'YYYY-MM') AS month, SUM(c.amount_paise)::bigint AS total, COUNT(*)::bigint AS n
      FROM (${cur}) c GROUP BY 1 ORDER BY 1`;
    const paid = await this.prisma.$queryRaw<{ member_id: string; total: bigint }[]>`
      SELECT p.member_id, SUM(p.paid_paise)::bigint AS total FROM (${cur}) c JOIN expense_payers p ON p.version_id = c.id GROUP BY 1`;
    const shares = await this.prisma.$queryRaw<{ member_id: string; total: bigint }[]>`
      SELECT s.member_id, SUM(s.share_paise)::bigint AS total FROM (${cur}) c JOIN expense_shares s ON s.version_id = c.id GROUP BY 1`;
    const [repaid] = await this.prisma.$queryRaw<{ total: bigint; n: bigint }[]>`
      SELECT COALESCE(SUM(amount_paise), 0)::bigint AS total, COUNT(*)::bigint AS n FROM settlement_claims
      WHERE scope_id = ${scopeId}::uuid AND status = 'CONFIRMED'
        AND (decision_at AT TIME ZONE ${tz})::date BETWEEN ${from}::date AND ${to}::date`;
    const [reversed] = await this.prisma.$queryRaw<{ n: bigint }[]>`
      SELECT COUNT(*)::bigint AS n FROM expenses e
      JOIN LATERAL (SELECT expense_date FROM expense_versions WHERE expense_id = e.id ORDER BY version_no DESC LIMIT 1) v ON TRUE
      WHERE e.scope_id = ${scopeId}::uuid AND e.status = 'REVERSED' AND v.expense_date BETWEEN ${from}::date AND ${to}::date`;

    const members = await this.prisma.membership.findMany({ where: { scopeId }, include: { user: true } });
    const balance = await this.prisma.scopeBalance.findUnique({ where: { scopeId_memberId: { scopeId, memberId: me.id } } });
    const paidBy = new Map(paid.map((r) => [r.member_id, r.total]));
    const shareBy = new Map(shares.map((r) => [r.member_id, r.total]));

    return {
      scopeId,
      from,
      to,
      timezone: tz,
      totalSpendPaise: total.total.toString(),
      expenseCount: Number(total.n),
      reversedCount: Number(reversed.n),
      byCategory: byCategory.map((r) => ({
        category: { id: r.id, code: r.code, label: r.label }, totalPaise: r.total.toString(), count: Number(r.n),
      })),
      byMonth: byMonth.map((r) => ({ month: r.month, totalPaise: r.total.toString(), count: Number(r.n) })),
      byMember: members
        .filter((m) => m.status === 'ACTIVE' || paidBy.has(m.id) || shareBy.has(m.id))
        .map((m) => ({
          membershipId: m.id, displayName: displayNameOf(m.user), isMe: m.id === me.id, active: m.status === 'ACTIVE',
          paidPaise: (paidBy.get(m.id) ?? 0n).toString(), sharePaise: (shareBy.get(m.id) ?? 0n).toString(),
        }))
        .sort((a, b) => Number(BigInt(b.sharePaise) - BigInt(a.sharePaise))),
      repayments: { totalPaise: repaid.total.toString(), count: Number(repaid.n) },
      mine: {
        paidPaise: (paidBy.get(me.id) ?? 0n).toString(),
        sharePaise: (shareBy.get(me.id) ?? 0n).toString(),
        outstandingPaise: (balance?.netPaise ?? 0n).toString(),
      },
    };
  }
}
