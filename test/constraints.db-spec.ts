/**
 * Negative tests for the SQL-managed safeguards (DB design §3), against a real
 * PostgreSQL engine with migrations 0001 + 0002 applied.
 */
import type { INestApplication } from '@nestjs/common';
import type { PrismaService } from '../src/common/prisma/prisma.service.js';
import { createTestApp, makeUser } from './db/harness.js';

describe('SQL safeguards', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let scopeId: string;
  let a: string; // membership ids
  let b: string;
  let userA: string;
  let categoryId: string;

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    const ua = await makeUser(prisma, 'Asha');
    const ub = await makeUser(prisma, 'Bharat');
    userA = ua.id;
    const scope = await prisma.scope.create({ data: { kind: 'GROUP' } });
    scopeId = scope.id;
    a = (await prisma.membership.create({ data: { scopeId, userId: ua.id, role: 'OWNER' } })).id;
    b = (await prisma.membership.create({ data: { scopeId, userId: ub.id, role: 'MEMBER' } })).id;
    categoryId = (await prisma.category.findUniqueOrThrow({ where: { code: 'food' } })).id;
  });

  afterAll(() => app.close());

  it('seed loaded the categories', async () => {
    expect(await prisma.category.count()).toBeGreaterThanOrEqual(16);
  });

  it('allows only one active owner per scope', async () => {
    await expect(prisma.membership.update({ where: { id: b }, data: { role: 'OWNER' } })).rejects.toThrow();
  });

  it('rejects a direct scope without a friendship', async () => {
    await expect(prisma.scope.create({ data: { kind: 'DIRECT' } })).rejects.toThrow(/scopes_direct_friendship_ck/);
  });

  it('accepts a balanced ledger event and rejects an unbalanced one at commit', async () => {
    const ok = await prisma.$transaction(async (tx) => {
      const e = await tx.ledgerEvent.create({
        data: { scopeId, sequenceNo: 1n, kind: 'SETTLEMENT', claimId: await claim(tx), actorUserId: userA },
      });
      await tx.ledgerEntry.createMany({
        data: [
          { eventId: e.id, scopeId, memberId: b, deltaPaise: 40000n },
          { eventId: e.id, scopeId, memberId: a, deltaPaise: -40000n },
        ],
      });
      await tx.eventEdge.create({ data: { eventId: e.id, scopeId, debtorId: a, creditorId: b, amountPaise: 40000n } });
      return e.id;
    });
    expect(ok).toBeTruthy();

    await expect(
      prisma.$transaction(async (tx) => {
        const e = await tx.ledgerEvent.create({
          data: { scopeId, sequenceNo: 2n, kind: 'SETTLEMENT', claimId: await claim(tx), actorUserId: userA },
        });
        await tx.ledgerEntry.createMany({
          data: [
            { eventId: e.id, scopeId, memberId: b, deltaPaise: 40000n },
            { eventId: e.id, scopeId, memberId: a, deltaPaise: -39999n },
          ],
        });
      }),
    ).rejects.toThrow(/entries summing to 1/);
  });

  it('rejects edges that do not reproduce the entries', async () => {
    await expect(
      prisma.$transaction(async (tx) => {
        const e = await tx.ledgerEvent.create({
          data: { scopeId, sequenceNo: 3n, kind: 'SETTLEMENT', claimId: await claim(tx), actorUserId: userA },
        });
        await tx.ledgerEntry.createMany({
          data: [
            { eventId: e.id, scopeId, memberId: b, deltaPaise: 100n },
            { eventId: e.id, scopeId, memberId: a, deltaPaise: -100n },
          ],
        });
        // Wrong direction: says B owes A.
        await tx.eventEdge.create({ data: { eventId: e.id, scopeId, debtorId: b, creditorId: a, amountPaise: 100n } });
      }),
    ).rejects.toThrow(/edges do not match entries/);
  });

  it('rejects an expense version whose shares do not add up', async () => {
    await expect(
      prisma.$transaction(async (tx) => {
        const exp = await tx.expense.create({ data: { scopeId, createdById: userA } });
        const v = await tx.expenseVersion.create({
          data: {
            expenseId: exp.id, scopeId, versionNo: 1, title: 'Dinner', amountPaise: 100000n,
            expenseDate: new Date('2026-12-20'), categoryId, splitMethod: 'EXACT', createdById: userA,
          },
        });
        await tx.expensePayer.create({ data: { versionId: v.id, scopeId, memberId: a, paidPaise: 100000n } });
        await tx.expenseShare.createMany({
          data: [
            { versionId: v.id, scopeId, memberId: a, sharePaise: 50000n, inputWeight: 50000n },
            { versionId: v.id, scopeId, memberId: b, sharePaise: 49900n, inputWeight: 49900n },
          ],
        });
      }),
    ).rejects.toThrow(/unbalanced/);
  });

  it('seals posted history: no updates, no deletes, no late child rows', async () => {
    const event = await prisma.ledgerEvent.findFirstOrThrow({ where: { scopeId } });
    await expect(prisma.ledgerEvent.update({ where: { id: event.id }, data: { reason: 'x' } })).rejects.toThrow(/immutable/);
    await expect(prisma.ledgerEntry.deleteMany({ where: { eventId: event.id } })).rejects.toThrow(/immutable/);
    const other = await makeUser(prisma, 'Chitra');
    const c = await prisma.membership.create({ data: { scopeId, userId: other.id, role: 'MEMBER' } });
    await expect(
      prisma.ledgerEntry.create({ data: { eventId: event.id, scopeId, memberId: c.id, deltaPaise: 1n } }),
    ).rejects.toThrow(/sealed/);
  });

  it('rejects a ledger entry that points at a member of another scope', async () => {
    const other = await prisma.scope.create({ data: { kind: 'GROUP' } });
    const u = await makeUser(prisma);
    const foreign = await prisma.membership.create({ data: { scopeId: other.id, userId: u.id, role: 'OWNER' } });
    await expect(
      prisma.$transaction(async (tx) => {
        const e = await tx.ledgerEvent.create({
          data: { scopeId, sequenceNo: 9n, kind: 'SETTLEMENT', claimId: await claim(tx), actorUserId: userA },
        });
        await tx.ledgerEntry.create({ data: { eventId: e.id, scopeId, memberId: foreign.id, deltaPaise: 5n } });
      }),
    ).rejects.toThrow();
  });

  it('enforces the claim state machine and immutable intent', async () => {
    const id = await claim(prisma);
    await expect(
      prisma.settlementClaim.update({ where: { id }, data: { status: 'CONFIRMED', revision: 2 } }),
    ).rejects.toThrow(/not allowed/);
    await expect(
      prisma.settlementClaim.update({ where: { id }, data: { amountPaise: 1n, revision: 2 } }),
    ).rejects.toThrow(/intent is immutable/);
    await prisma.settlementClaim.update({ where: { id }, data: { status: 'PENDING', revision: 2 } });
    await expect(
      prisma.settlementClaim.update({ where: { id }, data: { status: 'CONFIRMED', revision: 3 } }),
    ).rejects.toThrow(/requires its settlement event/);
  });

  it('balance_mismatches reports projection drift', async () => {
    await prisma.scopeBalance.create({ data: { scopeId, memberId: a, netPaise: 1n, revision: 0 } });
    const rows = await prisma.$queryRaw<{ member_id: string }[]>`
      SELECT member_id FROM balance_mismatches WHERE scope_id = ${scopeId}::uuid`;
    expect(rows.map((r) => r.member_id)).toContain(a);
  });

  async function claim(tx: Pick<PrismaService, 'settlementClaim'>) {
    const c = await tx.settlementClaim.create({
      data: { scopeId, debtorId: b, creditorId: a, amountPaise: 40000n, method: 'CASH' },
    });
    return c.id;
  }
});
