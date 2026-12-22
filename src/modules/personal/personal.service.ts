import { Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma, type PersonalEntry } from '@prisma/client';
import { audit } from '../../common/audit/audit.js';
import { dateOnly, DEFAULT_TZ, isoDate, isRealDate, localToday, parseRange } from '../../common/dates/local-date.js';
import { Errors } from '../../common/http/errors.js';
import type { Actor } from '../../common/http/request-context.js';
import { withIdempotency } from '../../common/idempotency/idempotency.js';
import { MoneyError, parseExpenseAmount } from '../../common/money/paise.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { pushUserChange, type Tx } from '../../common/scope/scope.helpers.js';
import { OBJECT_STORAGE, type ObjectStorage } from '../../common/storage/object-storage.js';
import type {
  ListPersonalQuery,
  PersonalEntryInputDto,
  PersonalSummaryQuery,
  PersonalTemplateDto,
  UpdatePersonalEntryDto,
} from './personal.dto.js';

const SUMMARY_MAX_DAYS = 3660;

type EntryWithCategory = PersonalEntry & { category: { id: string; code: string; label: string }; _count?: { attachments: number } };

/**
 * BR-44 private tracker. Owner-only: anyone else gets 404 (T27), nothing is
 * posted to a shared ledger, and nothing here notifies or shows friends (M32).
 */
@Injectable()
export class PersonalService {
  private readonly logger = new Logger(PersonalService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(OBJECT_STORAGE) private readonly storage: ObjectStorage,
  ) {}

  create(actor: Actor, dto: PersonalEntryInputDto, operationKey: string | undefined) {
    return this.prisma.$transaction((tx) =>
      withIdempotency(tx, actor.userId, operationKey, { op: 'personal.create', payload: dto }, async () => {
        const entry = await this.createIn(tx, actor, dto, { checkDuplicate: !dto.allowDuplicate });
        return this.view(entry);
      }),
    );
  }

  /** Also used when a personal recurring draft is posted (same transaction). */
  async createIn(tx: Tx, actor: Actor, dto: PersonalTemplateDto & { entryDate: string }, opts: { checkDuplicate: boolean }) {
    const v = await this.validate(tx, actor.userId, dto);
    if (opts.checkDuplicate) {
      const dup = await tx.personalEntry.findFirst({
        where: {
          ownerId: actor.userId, deletedAt: null, kind: dto.kind, amountPaise: v.amount, entryDate: v.date,
          title: { equals: v.title, mode: 'insensitive' },
        },
      });
      if (dup) {
        throw Errors.conflict('POSSIBLE_DUPLICATE', 'You already saved the same record for this day. Save it again?', {
          existingEntryId: dup.id,
        });
      }
    }
    const entry = await tx.personalEntry.create({
      data: {
        ownerId: actor.userId, kind: dto.kind, amountPaise: v.amount, categoryId: dto.categoryId, title: v.title,
        notes: v.notes, entryDate: v.date,
      },
      include: { category: true },
    });
    await pushUserChange(tx, actor.userId, { type: 'PERSONAL_CHANGED', entryId: entry.id });
    return entry;
  }

  async list(userId: string, q: ListPersonalQuery) {
    const limit = Math.min(q.limit ?? 50, 100);
    const c = decodeCursor(q.cursor);
    const where: Prisma.PersonalEntryWhereInput = {
      ownerId: userId,
      deletedAt: null,
      ...(q.kind ? { kind: q.kind } : {}),
      ...(q.categoryId ? { categoryId: q.categoryId } : {}),
      ...(q.from || q.to ? { entryDate: { ...(q.from ? { gte: dateOnly(q.from) } : {}), ...(q.to ? { lte: dateOnly(q.to) } : {}) } } : {}),
      ...(c
        ? {
            OR: [
              { entryDate: { lt: dateOnly(c.d) } },
              { entryDate: dateOnly(c.d), createdAt: { lt: new Date(c.c) } },
              { entryDate: dateOnly(c.d), createdAt: new Date(c.c), id: { lt: c.i } },
            ],
          }
        : {}),
    };
    const rows = await this.prisma.personalEntry.findMany({
      where,
      include: { category: true, _count: { select: { attachments: { where: { status: 'VERIFIED' } } } } },
      orderBy: [{ entryDate: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page.map((e) => this.view(e)),
      nextCursor: rows.length > limit && last ? encodeCursor(last) : null,
    };
  }

  async detail(userId: string, entryId: string) {
    const e = await this.prisma.personalEntry.findUnique({
      where: { id: entryId },
      include: { category: true, occurrence: true, _count: { select: { attachments: { where: { status: 'VERIFIED' } } } } },
    });
    if (!e || e.ownerId !== userId || e.deletedAt) throw Errors.notFound('ENTRY_NOT_FOUND');
    return { ...this.view(e), scheduleId: e.occurrence?.scheduleId ?? null };
  }

  update(actor: Actor, entryId: string, dto: UpdatePersonalEntryDto) {
    return this.prisma.$transaction(async (tx) => {
      const e = await this.lockOwn(tx, actor.userId, entryId);
      if (e.revision !== dto.expectedRevision) {
        throw Errors.conflict('REVISION_CONFLICT', 'This record changed on another device. Refresh and try again.', {
          currentRevision: e.revision,
        });
      }
      const v = await this.validate(tx, actor.userId, dto);
      const updated = await tx.personalEntry.update({
        where: { id: entryId },
        data: {
          kind: dto.kind, amountPaise: v.amount, categoryId: dto.categoryId, title: v.title, notes: v.notes, entryDate: v.date,
          revision: e.revision + 1, updatedAt: new Date(),
        },
        include: { category: true, _count: { select: { attachments: { where: { status: 'VERIFIED' } } } } },
      });
      await pushUserChange(tx, actor.userId, { type: 'PERSONAL_CHANGED', entryId });
      return this.view(updated);
    });
  }

  /** M32: soft delete; its private receipts are removed with it. */
  async remove(actor: Actor, entryId: string) {
    const keys = await this.prisma.$transaction(async (tx) => {
      await this.lockOwn(tx, actor.userId, entryId);
      await tx.personalEntry.update({ where: { id: entryId }, data: { deletedAt: new Date(), updatedAt: new Date() } });
      const files = await tx.attachment.findMany({ where: { personalEntryId: entryId, status: { not: 'DELETED' } } });
      await tx.attachment.updateMany({ where: { id: { in: files.map((f) => f.id) } }, data: { status: 'DELETED' } });
      await pushUserChange(tx, actor.userId, { type: 'PERSONAL_CHANGED', entryId });
      await audit(tx, actor, { action: 'PERSONAL_DELETE', targetType: 'personal_entry', targetId: entryId });
      return files.map((f) => f.objectKey);
    });
    for (const k of keys) {
      await this.storage.delete(k).catch((e: unknown) => this.logger.warn(`Delete failed: ${String(e)}`));
    }
    return { entryId, deleted: true };
  }

  /**
   * M30: personal net = income − private expenses (BR-44). The optional shared
   * view adds only my allocated shares of active group expenses: never group
   * totals and never repayments, so nothing is counted twice.
   */
  async summary(userId: string, q: PersonalSummaryQuery) {
    const { from, to } = parseRange(q.from, q.to, SUMMARY_MAX_DAYS);
    const base = Prisma.sql`owner_id = ${userId}::uuid AND deleted_at IS NULL AND entry_date BETWEEN ${from}::date AND ${to}::date`;

    const totals = await this.prisma.$queryRaw<{ kind: string; total: bigint; n: bigint }[]>`
      SELECT kind, COALESCE(SUM(amount_paise), 0)::bigint AS total, COUNT(*)::bigint AS n
      FROM personal_entries WHERE ${base} GROUP BY kind`;
    const byCategory = await this.prisma.$queryRaw<{ kind: string; id: string; code: string; label: string; total: bigint; n: bigint }[]>`
      SELECT p.kind, c.id, c.code, c.label, SUM(p.amount_paise)::bigint AS total, COUNT(*)::bigint AS n
      FROM personal_entries p JOIN categories c ON c.id = p.category_id
      WHERE ${Prisma.sql`p.owner_id = ${userId}::uuid AND p.deleted_at IS NULL AND p.entry_date BETWEEN ${from}::date AND ${to}::date`}
      GROUP BY p.kind, c.id, c.code, c.label ORDER BY total DESC`;
    const byMonth = await this.prisma.$queryRaw<{ month: string; kind: string; total: bigint }[]>`
      SELECT to_char(entry_date, 'YYYY-MM') AS month, kind, SUM(amount_paise)::bigint AS total
      FROM personal_entries WHERE ${base} GROUP BY 1, 2 ORDER BY 1`;

    const income = totals.find((t) => t.kind === 'INCOME')?.total ?? 0n;
    const expense = totals.find((t) => t.kind === 'EXPENSE')?.total ?? 0n;
    const months = new Map<string, { income: bigint; expense: bigint }>();
    for (const r of byMonth) {
      const m = months.get(r.month) ?? { income: 0n, expense: 0n };
      if (r.kind === 'INCOME') m.income += r.total;
      else m.expense += r.total;
      months.set(r.month, m);
    }

    let shared: { sharePaise: string; totalCostPaise: string; byCategory: unknown[] } | null = null;
    if (q.includeShared === 'true') {
      const rows = await this.prisma.$queryRaw<{ id: string; code: string; label: string; total: bigint }[]>`
        SELECT c.id, c.code, c.label, SUM(s.share_paise)::bigint AS total
        FROM expenses e
        JOIN LATERAL (SELECT id, expense_date, category_id FROM expense_versions WHERE expense_id = e.id ORDER BY version_no DESC LIMIT 1) v ON TRUE
        JOIN expense_shares s ON s.version_id = v.id
        JOIN memberships m ON m.id = s.member_id
        JOIN categories c ON c.id = v.category_id
        WHERE e.status = 'ACTIVE' AND m.user_id = ${userId}::uuid AND v.expense_date BETWEEN ${from}::date AND ${to}::date
        GROUP BY c.id, c.code, c.label ORDER BY total DESC`;
      const share = rows.reduce((a, r) => a + r.total, 0n);
      shared = {
        sharePaise: share.toString(),
        totalCostPaise: (expense + share).toString(),
        byCategory: rows.map((r) => ({ category: { id: r.id, code: r.code, label: r.label }, totalPaise: r.total.toString() })),
      };
    }

    return {
      from,
      to,
      incomePaise: income.toString(),
      expensePaise: expense.toString(),
      netPaise: (income - expense).toString(),
      entryCount: Number(totals.reduce((a, t) => a + t.n, 0n)),
      byCategory: byCategory.map((r) => ({
        kind: r.kind, category: { id: r.id, code: r.code, label: r.label }, totalPaise: r.total.toString(), count: Number(r.n),
      })),
      byMonth: [...months].map(([month, m]) => ({
        month, incomePaise: m.income.toString(), expensePaise: m.expense.toString(), netPaise: (m.income - m.expense).toString(),
      })),
      shared,
    };
  }

  private async lockOwn(tx: Tx, userId: string, entryId: string) {
    const rows = await tx.$queryRaw<{ id: string; owner_id: string; revision: number; deleted_at: Date | null }[]>`
      SELECT id, owner_id, revision, deleted_at FROM personal_entries WHERE id = ${entryId}::uuid FOR UPDATE`;
    const e = rows[0];
    if (!e || e.owner_id !== userId || e.deleted_at) throw Errors.notFound('ENTRY_NOT_FOUND');
    return { id: e.id, revision: e.revision };
  }

  /** Positive INR up to ₹10 lakh, a real date not in the future, a personal category (M31). */
  async validate(tx: Tx, userId: string, dto: PersonalTemplateDto & { entryDate?: string }) {
    const title = dto.title.trim();
    if (!title) throw Errors.rule('TITLE_REQUIRED', 'Enter a description');
    let amount: bigint;
    try {
      amount = parseExpenseAmount(dto.amountPaise);
    } catch (e) {
      if (e instanceof MoneyError) throw Errors.rule(e.code, e.message);
      throw e;
    }
    let date = dateOnly('1970-01-01');
    if (dto.entryDate !== undefined) {
      if (!isRealDate(dto.entryDate)) throw Errors.rule('DATE_INVALID', 'Choose a valid date');
      const pref = await tx.preference.findUnique({ where: { userId } });
      if (dto.entryDate > localToday(pref?.timezone ?? DEFAULT_TZ)) {
        throw Errors.rule('DATE_IN_FUTURE', 'The date cannot be in the future');
      }
      date = dateOnly(dto.entryDate);
    }
    const category = await tx.category.findUnique({ where: { id: dto.categoryId } });
    if (!category || !category.active || category.kind === 'SHARED') throw Errors.rule('CATEGORY_INVALID', 'Choose a valid category');
    return { title, amount, date, notes: dto.notes?.trim() || null };
  }

  view(e: EntryWithCategory) {
    return {
      entryId: e.id,
      kind: e.kind,
      title: e.title,
      amountPaise: e.amountPaise.toString(),
      entryDate: isoDate(e.entryDate),
      category: { id: e.category.id, code: e.category.code, label: e.category.label },
      notes: e.notes,
      revision: e.revision,
      receiptCount: e._count?.attachments ?? 0,
      createdAt: e.createdAt,
      updatedAt: e.updatedAt,
    };
  }
}

function encodeCursor(e: { id: string; entryDate: Date; createdAt: Date }): string {
  return Buffer.from(JSON.stringify({ d: isoDate(e.entryDate), c: e.createdAt.toISOString(), i: e.id })).toString('base64url');
}

function decodeCursor(s?: string): { d: string; c: string; i: string } | null {
  if (!s) return null;
  try {
    const v = JSON.parse(Buffer.from(s, 'base64url').toString()) as { d: string; c: string; i: string };
    if (isRealDate(v.d) && !Number.isNaN(Date.parse(v.c)) && /^[0-9a-f-]{36}$/.test(v.i)) return v;
  } catch {
    /* fall through */
  }
  throw Errors.badRequest('CURSOR_INVALID');
}
