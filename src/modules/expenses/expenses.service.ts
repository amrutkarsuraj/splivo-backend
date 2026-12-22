import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { audit, outbox } from '../../common/audit/audit.js';
import { Errors } from '../../common/http/errors.js';
import type { Actor } from '../../common/http/request-context.js';
import { withIdempotency } from '../../common/idempotency/idempotency.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import {
  bumpScope,
  lockScope,
  requireActiveScope,
  requireMember,
  type LockedScope,
  type Tx,
} from '../../common/scope/scope.helpers.js';
import { displayNameOf } from '../groups/groups.service.js';
import { LedgerService } from '../ledger/ledger.service.js';
import { revalidateClaims } from '../settlements/claim-reservations.js';
import { calculateExpense, todayIn, type CalculatedExpense } from './expense.calc.js';
import type { ExpenseInputDto, ListExpensesQuery, ReverseExpenseDto, UpdateExpenseDto } from './expenses.dto.js';

const iso = (d: Date) => d.toISOString().slice(0, 10);

@Injectable()
export class ExpensesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
  ) {}

  /** M22: server-calculated shares and net changes. Writes nothing. */
  preview(userId: string, scopeId: string, dto: ExpenseInputDto) {
    return this.prisma.$transaction(async (tx) => {
      await requireMember(tx, scopeId, userId);
      const calc = await this.validate(tx, scopeId, userId, dto);
      const names = await this.memberNames(tx, scopeId);
      return {
        amountPaise: calc.amount.toString(),
        splitMethod: calc.splitMethod,
        payers: calc.payers.map((p) => ({ membershipId: p.memberId, displayName: names.get(p.memberId), paidPaise: p.paidPaise.toString() })),
        shares: calc.shares.map((s) => ({
          membershipId: s.memberId, displayName: names.get(s.memberId), sharePaise: s.sharePaise.toString(), inputWeight: s.inputWeight.toString(),
        })),
        netChanges: [...calc.deltas].map(([m, d]) => ({ membershipId: m, displayName: names.get(m), deltaPaise: d.toString() })),
      };
    });
  }

  /** M16/M22: atomic, idempotent posting (BR-14, TDD §5 atomic write). */
  create(actor: Actor, scopeId: string, dto: ExpenseInputDto, operationKey: string | undefined) {
    return this.prisma.$transaction(async (tx) =>
      withIdempotency(tx, actor.userId, operationKey, { op: 'expense.create', payload: { scopeId, dto } }, async () => {
        const expenseId = await this.createIn(tx, actor, scopeId, dto);
        return this.detailIn(tx, expenseId, actor.userId);
      }),
    );
  }

  /**
   * The posting itself, inside the caller's transaction (also used when a
   * recurring draft is posted, so both happen atomically). Locks the scope first.
   */
  async createIn(tx: Tx, actor: Actor, scopeId: string, dto: ExpenseInputDto): Promise<string> {
    const scope = await lockScope(tx, scopeId);
    await requireMember(tx, scopeId, actor.userId);
    await this.requireWritable(tx, scope);
    const calc = await this.validate(tx, scopeId, actor.userId, dto);

    const expense = await tx.expense.create({ data: { scopeId, createdById: actor.userId } });
    const revision = await bumpScope(tx, scopeId, { type: 'EXPENSE_CREATED', expenseId: expense.id });
    const version = await this.writeVersion(tx, expense.id, scopeId, 1, calc, dto.categoryId, actor.userId, null);
    await this.ledger.post(tx, {
      scopeId, revision, kind: 'EXPENSE', actorUserId: actor.userId, expenseVersionId: version.id, deltas: calc.deltas,
    });
    await revalidateClaims(tx, scope, actor.userId);
    await outbox(tx, {
      scopeId, eventType: 'EXPENSE_CREATED', dedupeKey: `expense-created:${expense.id}`,
      payload: { scopeId, expenseId: expense.id, actorUserId: actor.userId },
    });
    return expense.id;
  }

  detailForUser(tx: Tx, expenseId: string, userId: string) {
    return this.detailIn(tx, expenseId, userId);
  }

  /**
   * Checks a recurring template without posting: the numbers, current members
   * and category (BR-40/BR-43). The date is checked when a draft is posted.
   */
  async validateTemplate(tx: Tx, scopeId: string, userId: string, dto: Omit<ExpenseInputDto, 'expenseDate'>) {
    const pref = await tx.preference.findUnique({ where: { userId } });
    const today = todayIn(pref?.timezone ?? 'Asia/Kolkata');
    return this.validate(tx, scopeId, userId, { ...dto, expenseDate: today });
  }

  /** BR-32/BR-33: reverse the current version and post the replacement atomically. */
  update(actor: Actor, expenseId: string, dto: UpdateExpenseDto, operationKey: string | undefined) {
    return this.prisma.$transaction(async (tx) =>
      withIdempotency(tx, actor.userId, operationKey, { op: 'expense.update', payload: { expenseId, dto } }, async () => {
        const { scope, expense, current } = await this.lockForCorrection(tx, actor, expenseId, dto.expectedRevision);
        const calc = await this.validate(tx, scope.id, actor.userId, dto);
        const reason = dto.reason.trim();

        const revision = await bumpScope(tx, scope.id, { type: 'EXPENSE_UPDATED', expenseId });
        await this.ledger.reverse(tx, { scopeId: scope.id, revision, eventId: current.ledgerEvent!.id, actorUserId: actor.userId, reason });
        const nextNo = expense.revision + 1;
        const version = await this.writeVersion(tx, expenseId, scope.id, nextNo, calc, dto.categoryId, actor.userId, reason);
        await this.ledger.post(tx, {
          scopeId: scope.id, revision, kind: 'EXPENSE', actorUserId: actor.userId, expenseVersionId: version.id, deltas: calc.deltas,
        });
        await tx.expense.update({ where: { id: expenseId }, data: { revision: nextNo, updatedAt: new Date() } });
        await audit(tx, actor, { action: 'EXPENSE_EDIT', targetType: 'expense', targetId: expenseId, reason, metadata: { versionNo: nextNo } });
        await outbox(tx, {
          scopeId: scope.id, eventType: 'EXPENSE_UPDATED', dedupeKey: `expense-updated:${expenseId}:${nextNo}`,
          payload: { scopeId: scope.id, expenseId, actorUserId: actor.userId },
        });
        await revalidateClaims(tx, scope, actor.userId); // BR-30
        return this.detailIn(tx, expenseId, actor.userId);
      }),
    );
  }

  /** BR-34: full reversal; history and past settlements remain. */
  reverse(actor: Actor, expenseId: string, dto: ReverseExpenseDto, operationKey: string | undefined) {
    return this.prisma.$transaction(async (tx) =>
      withIdempotency(tx, actor.userId, operationKey, { op: 'expense.reverse', payload: { expenseId, dto } }, async () => {
        const { scope, expense, current } = await this.lockForCorrection(tx, actor, expenseId, dto.expectedRevision);
        const reason = dto.reason.trim();
        const revision = await bumpScope(tx, scope.id, { type: 'EXPENSE_REVERSED', expenseId });
        await this.ledger.reverse(tx, { scopeId: scope.id, revision, eventId: current.ledgerEvent!.id, actorUserId: actor.userId, reason });
        await tx.expense.update({
          where: { id: expenseId }, data: { status: 'REVERSED', revision: expense.revision + 1, updatedAt: new Date() },
        });
        await revalidateClaims(tx, scope, actor.userId); // BR-30
        await audit(tx, actor, { action: 'EXPENSE_REVERSE', targetType: 'expense', targetId: expenseId, reason });
        await outbox(tx, {
          scopeId: scope.id, eventType: 'EXPENSE_REVERSED', dedupeKey: `expense-reversed:${expenseId}`,
          payload: { scopeId: scope.id, expenseId, actorUserId: actor.userId },
        });
        return this.detailIn(tx, expenseId, actor.userId);
      }),
    );
  }

  /** M12 expenses tab / M39: newest first, filters on the current version. */
  async list(userId: string, scopeId: string, q: ListExpensesQuery) {
    const me = await requireMember(this.prisma, scopeId, userId);
    const limit = Math.min(q.limit ?? 50, 100);
    const cursor = decodeCursor(q.cursor);
    const filters: Prisma.Sql[] = [Prisma.sql`TRUE`];
    if (q.includeReversed !== 'true') filters.push(Prisma.sql`e.status = 'ACTIVE'`);
    if (q.from) filters.push(Prisma.sql`v.expense_date >= ${q.from}::date`);
    if (q.to) filters.push(Prisma.sql`v.expense_date <= ${q.to}::date`);
    if (q.categoryId) filters.push(Prisma.sql`v.category_id = ${q.categoryId}::uuid`);
    if (q.payerMembershipId) {
      filters.push(Prisma.sql`EXISTS (SELECT 1 FROM expense_payers p WHERE p.version_id = v.id AND p.member_id = ${q.payerMembershipId}::uuid)`);
    }
    if (cursor) {
      filters.push(Prisma.sql`(v.expense_date, e.created_at, e.id) < (${cursor.d}::date, ${cursor.c}::timestamptz, ${cursor.i}::uuid)`);
    }

    const rows = await this.prisma.$queryRaw<{ id: string; version_id: string; expense_date: Date; created_at: Date }[]>`
      SELECT e.id, v.id AS version_id, v.expense_date, e.created_at
      FROM expenses e
      JOIN LATERAL (
        SELECT * FROM expense_versions WHERE expense_id = e.id ORDER BY version_no DESC LIMIT 1
      ) v ON TRUE
      WHERE e.scope_id = ${scopeId}::uuid AND ${Prisma.join(filters, ' AND ')}
      ORDER BY v.expense_date DESC, e.created_at DESC, e.id DESC
      LIMIT ${limit + 1}`;

    const page = rows.slice(0, limit);
    const versions = await this.prisma.expenseVersion.findMany({
      where: { id: { in: page.map((r) => r.version_id) } },
      include: { expense: true, category: true, payers: { include: { member: { include: { user: true } } } }, shares: true },
    });
    const byId = new Map(versions.map((v) => [v.id, v]));
    const last = page.at(-1);
    return {
      items: page.map((r) => {
        const v = byId.get(r.version_id)!;
        const paid = v.payers.find((p) => p.memberId === me.id)?.paidPaise ?? 0n;
        const share = v.shares.find((s) => s.memberId === me.id)?.sharePaise ?? 0n;
        const firstPayer = v.payers[0];
        return {
          expenseId: v.expenseId,
          status: v.expense.status,
          revision: v.expense.revision,
          title: v.title,
          amountPaise: v.amountPaise.toString(),
          expenseDate: iso(v.expenseDate),
          category: { id: v.category.id, code: v.category.code, label: v.category.label },
          payerSummary: {
            count: v.payers.length,
            displayName: firstPayer ? displayNameOf(firstPayer.member.user) : null,
            isMe: firstPayer?.memberId === me.id,
          },
          mySharePaise: share.toString(),
          myNetPaise: (v.expense.status === 'ACTIVE' ? paid - share : 0n).toString(),
          createdAt: v.expense.createdAt,
        };
      }),
      nextCursor: rows.length > limit && last ? encodeCursor(last) : null,
    };
  }

  detail(userId: string, expenseId: string) {
    return this.prisma.$transaction((tx) => this.detailIn(tx, expenseId, userId));
  }

  /** M23: current breakdown, full history, and what the caller may do. */
  private async detailIn(tx: Tx, expenseId: string, userId: string) {
    const expense = await tx.expense.findUnique({
      where: { id: expenseId },
      include: {
        createdBy: true,
        scope: { include: { friendship: true } },
        versions: {
          orderBy: { versionNo: 'asc' },
          include: {
            category: true,
            createdBy: true,
            payers: { include: { member: { include: { user: true } } } },
            shares: { include: { member: { include: { user: true } } } },
            ledgerEvent: { include: { reversedBy: { include: { actor: true } } } },
          },
        },
      },
    });
    if (!expense) throw Errors.notFound('EXPENSE_NOT_FOUND');
    const me = await requireMember(tx, expense.scopeId, userId).catch(() => {
      throw Errors.notFound('EXPENSE_NOT_FOUND');
    });

    const current = expense.versions.at(-1)!;
    const paid = current.payers.find((p) => p.memberId === me.id)?.paidPaise ?? 0n;
    const share = current.shares.find((s) => s.memberId === me.id)?.sharePaise ?? 0n;
    const writable =
      expense.scope.status === 'ACTIVE' &&
      (expense.scope.kind === 'GROUP' || expense.scope.friendship?.status === 'ACTIVE');
    const mayCorrect = expense.createdById === userId || me.role === 'OWNER';
    const reversal = expense.status === 'REVERSED' ? current.ledgerEvent?.reversedBy : null;

    return {
      expenseId: expense.id,
      scopeId: expense.scopeId,
      status: expense.status,
      revision: expense.revision,
      createdBy: { userId: expense.createdById, displayName: displayNameOf(expense.createdBy) },
      canEdit: expense.status === 'ACTIVE' && writable && mayCorrect,
      canReverse: expense.status === 'ACTIVE' && writable && mayCorrect,
      myNetPaise: (expense.status === 'ACTIVE' ? paid - share : 0n).toString(),
      mySharePaise: share.toString(),
      current: {
        versionNo: current.versionNo,
        title: current.title,
        amountPaise: current.amountPaise.toString(),
        expenseDate: iso(current.expenseDate),
        category: { id: current.category.id, code: current.category.code, label: current.category.label },
        notes: current.notes,
        splitMethod: current.splitMethod,
        payers: current.payers.map((p) => ({
          membershipId: p.memberId, displayName: displayNameOf(p.member.user), paidPaise: p.paidPaise.toString(), isMe: p.memberId === me.id,
        })),
        shares: current.shares.map((s) => ({
          membershipId: s.memberId, displayName: displayNameOf(s.member.user), sharePaise: s.sharePaise.toString(),
          inputWeight: s.inputWeight.toString(), isMe: s.memberId === me.id,
        })),
      },
      history: [
        ...expense.versions.map((v) => ({
          kind: v.versionNo === 1 ? 'CREATED' : 'EDITED',
          versionNo: v.versionNo,
          title: v.title,
          amountPaise: v.amountPaise.toString(),
          by: displayNameOf(v.createdBy),
          reason: v.reason,
          at: v.createdAt,
        })),
        ...(reversal
          ? [{ kind: 'REVERSED', versionNo: current.versionNo, title: current.title, amountPaise: current.amountPaise.toString(),
               by: displayNameOf(reversal.actor), reason: reversal.reason, at: reversal.createdAt }]
          : []),
      ],
    };
  }

  private async lockForCorrection(tx: Tx, actor: Actor, expenseId: string, expectedRevision: number) {
    const found = await tx.expense.findUnique({ where: { id: expenseId } });
    if (!found) throw Errors.notFound('EXPENSE_NOT_FOUND');
    const scope = await lockScope(tx, found.scopeId);
    const me = await requireMember(tx, scope.id, actor.userId).catch(() => {
      throw Errors.notFound('EXPENSE_NOT_FOUND');
    });
    await this.requireWritable(tx, scope);
    const expense = await tx.expense.findUniqueOrThrow({ where: { id: expenseId } });
    if (expense.createdById !== actor.userId && me.role !== 'OWNER') {
      throw Errors.forbidden('NOT_CREATOR', 'Only the person who added this expense or the group owner can change it');
    }
    if (expense.status !== 'ACTIVE') throw Errors.rule('EXPENSE_REVERSED', 'This expense was already reversed');
    if (expense.revision !== expectedRevision) {
      throw Errors.conflict('REVISION_CONFLICT', 'This expense changed. Refresh and review it again.', { currentRevision: expense.revision });
    }
    const current = await tx.expenseVersion.findFirstOrThrow({
      where: { expenseId }, orderBy: { versionNo: 'desc' }, include: { ledgerEvent: true },
    });
    return { scope, expense, current };
  }

  /** Archived/frozen scopes and blocked friendships accept no new financial writes. */
  async requireWritable(tx: Tx, scope: LockedScope) {
    requireActiveScope(scope);
    if (scope.kind === 'DIRECT') {
      const s = await tx.scope.findUniqueOrThrow({ where: { id: scope.id }, include: { friendship: true } });
      if (s.friendship?.status !== 'ACTIVE') throw Errors.rule('FRIENDSHIP_NOT_ACTIVE', 'You cannot add expenses with this person');
    }
  }

  /** BR-07 – BR-13: numbers, active members of this scope, and a usable category. */
  private async validate(tx: Tx, scopeId: string, userId: string, dto: ExpenseInputDto): Promise<CalculatedExpense> {
    const pref = await tx.preference.findUnique({ where: { userId } });
    const calc = calculateExpense(dto, todayIn(pref?.timezone ?? 'Asia/Kolkata'));

    const ids = new Set([...calc.payers.map((p) => p.memberId), ...calc.shares.map((s) => s.memberId)]);
    const members = await tx.membership.findMany({ where: { id: { in: [...ids] }, scopeId, status: 'ACTIVE' } });
    if (members.length !== ids.size) {
      throw Errors.rule('MEMBER_NOT_ACTIVE', 'Everyone on an expense must be a current member');
    }
    const category = await tx.category.findUnique({ where: { id: dto.categoryId } });
    if (!category || !category.active || category.kind === 'PERSONAL') {
      throw Errors.rule('CATEGORY_INVALID', 'Choose a valid category');
    }
    return calc;
  }

  private async writeVersion(
    tx: Tx, expenseId: string, scopeId: string, versionNo: number, calc: CalculatedExpense,
    categoryId: string, createdById: string, reason: string | null,
  ) {
    const version = await tx.expenseVersion.create({
      data: {
        expenseId, scopeId, versionNo, title: calc.title, amountPaise: calc.amount, expenseDate: calc.expenseDate,
        categoryId, notes: calc.notes, splitMethod: calc.splitMethod, algorithmVersion: calc.algorithmVersion,
        createdById, reason,
      },
    });
    await tx.expensePayer.createMany({
      data: calc.payers.map((p) => ({ versionId: version.id, scopeId, memberId: p.memberId, paidPaise: p.paidPaise })),
    });
    await tx.expenseShare.createMany({
      data: calc.shares.map((s) => ({
        versionId: version.id, scopeId, memberId: s.memberId, sharePaise: s.sharePaise, inputWeight: s.inputWeight,
      })),
    });
    return version;
  }

  private async memberNames(tx: Tx, scopeId: string) {
    const ms = await tx.membership.findMany({ where: { scopeId }, include: { user: true } });
    return new Map(ms.map((m) => [m.id, displayNameOf(m.user)]));
  }
}

function encodeCursor(r: { id: string; expense_date: Date; created_at: Date }): string {
  return Buffer.from(JSON.stringify({ d: iso(r.expense_date), c: r.created_at.toISOString(), i: r.id })).toString('base64url');
}

function decodeCursor(s?: string): { d: string; c: string; i: string } | null {
  if (!s) return null;
  try {
    const v = JSON.parse(Buffer.from(s, 'base64url').toString()) as { d: string; c: string; i: string };
    if (/^\d{4}-\d{2}-\d{2}$/.test(v.d) && !Number.isNaN(Date.parse(v.c)) && /^[0-9a-f-]{36}$/.test(v.i)) return v;
  } catch {
    /* fall through */
  }
  throw Errors.badRequest('CURSOR_INVALID');
}
