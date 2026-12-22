import type { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { outbox } from '../../common/audit/audit.js';
import { DEFAULT_TZ, isoDate } from '../../common/dates/local-date.js';
import { toRupeeString } from '../../common/money/paise.js';
import type { ObjectStorage } from '../../common/storage/object-storage.js';
import { displayNameOf } from '../groups/groups.service.js';
import { raw, text, toCsv, type Cell } from './csv.js';

export const EXPORT_TTL_HOURS = 24;
export const MAX_EXPORT_ROWS = 50_000;

export const GROUP_COLUMNS = [
  'record_type', 'record_id', 'date', 'title', 'category', 'amount_inr', 'status', 'method', 'paid_by', 'paid_to', 'shares',
  'recorded_by', 'recorded_at',
];
export const PERSONAL_COLUMNS = ['record_type', 'record_id', 'date', 'title', 'category', 'amount_inr', 'notes', 'recorded_at'];

/**
 * Worker step for an export (BR-46 / M40). Access is checked again here, a
 * group export never contains private records, and settlements carry the
 * method only, never a UPI ID or payment reference. The file is private and
 * expires; downloads re-check access again.
 */
export async function buildExport(prisma: PrismaClient, storage: ObjectStorage, exportId: string): Promise<void> {
  const job = await prisma.exportJob.findUnique({ where: { id: exportId } });
  if (!job || (job.status !== 'QUEUED' && job.status !== 'RUNNING')) return;
  await prisma.exportJob.update({ where: { id: exportId }, data: { status: 'RUNNING' } });

  const fail = async (reason: string) => {
    await prisma.$transaction(async (tx) => {
      await tx.exportJob.update({ where: { id: exportId }, data: { status: 'FAILED' } });
      await outbox(tx, { eventType: 'EXPORT_FAILED', dedupeKey: `export-failed:${exportId}`, payload: { exportId, ownerId: job.ownerId, reason } });
    });
  };

  const from = isoDate(job.fromDate);
  const to = isoDate(job.toDate);
  let body: Buffer;
  if (job.scopeId) {
    const member = await prisma.membership.findFirst({ where: { scopeId: job.scopeId, userId: job.ownerId, status: 'ACTIVE' } });
    if (!member) return fail('ACCESS_REVOKED');
    const tz = (await prisma.preference.findUnique({ where: { userId: job.ownerId } }))?.timezone ?? DEFAULT_TZ;
    const rows = await groupRows(prisma, job.scopeId, from, to, tz);
    if (rows === null) return fail('TOO_LARGE');
    body = toCsv(GROUP_COLUMNS, rows);
  } else {
    const entries = await prisma.personalEntry.findMany({
      where: { ownerId: job.ownerId, deletedAt: null, entryDate: { gte: job.fromDate, lte: job.toDate } },
      include: { category: true },
      orderBy: [{ entryDate: 'asc' }, { createdAt: 'asc' }],
      take: MAX_EXPORT_ROWS + 1,
    });
    if (entries.length > MAX_EXPORT_ROWS) return fail('TOO_LARGE');
    body = toCsv(PERSONAL_COLUMNS, entries.map((e) => [
      raw(e.kind), raw(e.id), raw(isoDate(e.entryDate)), text(e.title), text(e.category.label), raw(toRupeeString(e.amountPaise)),
      text(e.notes), raw(e.createdAt.toISOString()),
    ]));
  }

  const objectKey = `x/${randomUUID()}`;
  await storage.putObject(objectKey, body, 'text/csv; charset=utf-8');
  const expiresAt = new Date(Date.now() + EXPORT_TTL_HOURS * 3600_000);
  await prisma.$transaction(async (tx) => {
    const a = await tx.attachment.create({
      data: {
        ownerId: job.ownerId, scopeId: job.scopeId, purpose: 'EXPORT', objectKey, mimeType: 'text/csv',
        byteSize: BigInt(body.length), status: 'VERIFIED', expiresAt,
      },
    });
    await tx.exportJob.update({ where: { id: exportId }, data: { status: 'READY', attachmentId: a.id, expiresAt } });
    await outbox(tx, {
      scopeId: job.scopeId ?? undefined, eventType: 'EXPORT_READY', dedupeKey: `export-ready:${exportId}`,
      payload: { exportId, ownerId: job.ownerId },
    });
  });
}

async function groupRows(prisma: PrismaClient, scopeId: string, from: string, to: string, tz: string): Promise<Cell[][] | null> {
  const ids = await prisma.$queryRaw<{ version_id: string }[]>`
    SELECT v.id AS version_id FROM expenses e
    JOIN LATERAL (SELECT id, expense_date FROM expense_versions WHERE expense_id = e.id ORDER BY version_no DESC LIMIT 1) v ON TRUE
    WHERE e.scope_id = ${scopeId}::uuid AND v.expense_date BETWEEN ${from}::date AND ${to}::date
    ORDER BY v.expense_date, e.created_at LIMIT ${MAX_EXPORT_ROWS + 1}`;
  const claims = await prisma.$queryRaw<{ id: string; local_date: Date }[]>`
    SELECT id, (decision_at AT TIME ZONE ${tz})::date AS local_date FROM settlement_claims
    WHERE scope_id = ${scopeId}::uuid AND status IN ('CONFIRMED', 'REVERSED') AND decision_at IS NOT NULL
      AND (decision_at AT TIME ZONE ${tz})::date BETWEEN ${from}::date AND ${to}::date
    ORDER BY decision_at LIMIT ${MAX_EXPORT_ROWS + 1}`;
  if (ids.length + claims.length > MAX_EXPORT_ROWS) return null;

  const members = await prisma.membership.findMany({ where: { scopeId }, include: { user: true } });
  const who = new Map(members.map((m) => [m.id, displayNameOf(m.user)]));
  const versions = await prisma.expenseVersion.findMany({
    where: { id: { in: ids.map((r) => r.version_id) } },
    include: { expense: true, category: true, createdBy: true, payers: true, shares: true },
  });
  const byId = new Map(versions.map((v) => [v.id, v]));
  const list = (xs: { memberId: string; amount: bigint }[]) =>
    xs.map((x) => `${who.get(x.memberId) ?? 'Former member'} ${toRupeeString(x.amount)}`).join('; ');

  const rows: Cell[][] = [];
  for (const { version_id } of ids) {
    const v = byId.get(version_id)!;
    rows.push([
      raw('EXPENSE'), raw(v.expenseId), raw(isoDate(v.expenseDate)), text(v.title), text(v.category.label),
      raw(toRupeeString(v.amountPaise)), raw(v.expense.status), raw(v.splitMethod),
      text(list(v.payers.map((p) => ({ memberId: p.memberId, amount: p.paidPaise })))), text(''),
      text(list(v.shares.map((s) => ({ memberId: s.memberId, amount: s.sharePaise })))),
      text(displayNameOf(v.createdBy)), raw(v.createdAt.toISOString()),
    ]);
  }
  const claimRows = await prisma.settlementClaim.findMany({ where: { id: { in: claims.map((c) => c.id) } } });
  const claimById = new Map(claimRows.map((c) => [c.id, c]));
  for (const { id, local_date } of claims) {
    const c = claimById.get(id)!;
    rows.push([
      raw('SETTLEMENT'), raw(c.id), raw(isoDate(local_date)), text('Payment'), text(''), raw(toRupeeString(c.amountPaise)),
      raw(c.status), raw(c.method), text(who.get(c.debtorId) ?? 'Former member'), text(who.get(c.creditorId) ?? 'Former member'),
      text(''), text(''), raw((c.claimedAt ?? c.createdAt).toISOString()),
    ]);
  }
  return rows;
}
