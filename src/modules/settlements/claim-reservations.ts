import { outbox } from '../../common/audit/audit.js';
import { reserveClaims, type NetVector, type ReservationOutcome } from '../../common/money/ledger.js';
import { bumpScope, lockScope, type LockedScope, type Tx } from '../../common/scope/scope.helpers.js';

/**
 * BR-27/BR-28: confirmed balances and edges with every PENDING claim applied
 * in submission order. Call with the scope lock held.
 */
export async function reservationState(tx: Tx, scope: Pick<LockedScope, 'id' | 'simplify_debts'>): Promise<ReservationOutcome> {
  const [balances, edges, pending] = await Promise.all([
    tx.scopeBalance.findMany({ where: { scopeId: scope.id, netPaise: { not: 0n } } }),
    tx.obligationEdge.findMany({ where: { scopeId: scope.id } }),
    tx.settlementClaim.findMany({
      where: { scopeId: scope.id, status: 'PENDING' },
      orderBy: [{ claimedAt: 'asc' }, { id: 'asc' }],
    }),
  ]);
  const confirmed: NetVector = new Map(balances.map((b) => [b.memberId, b.netPaise]));
  return reserveClaims(
    scope.simplify_debts ? 'SIMPLIFIED' : 'DIRECT',
    confirmed,
    edges.map((e) => ({ debtorId: e.debtorId, creditorId: e.creditorId, amountPaise: e.amountPaise })),
    pending.map((c) => ({ id: c.id, debtorId: c.debtorId, creditorId: c.creditorId, amountPaise: c.amountPaise })),
  );
}

/**
 * BR-30: after any ledger change, pending claims that no longer fit move to
 * NEEDS_REVIEW whole. Amounts are never reduced and nothing is rejected
 * automatically: a real transfer may have happened. Both parties are notified.
 */
export async function revalidateClaims(tx: Tx, scope: Pick<LockedScope, 'id' | 'simplify_debts'>, actorUserId: string) {
  const { rejected } = await reservationState(tx, scope);
  for (const p of rejected) {
    const claim = await tx.settlementClaim.findUniqueOrThrow({ where: { id: p.id } });
    await tx.settlementClaim.update({
      where: { id: p.id },
      data: { status: 'NEEDS_REVIEW', revision: claim.revision + 1, updatedAt: new Date() },
    });
    await tx.claimStatusHistory.create({
      data: {
        claimId: p.id, actorUserId, fromStatus: 'PENDING', toStatus: 'NEEDS_REVIEW',
        reason: 'Balances changed after a correction. Check together before paying again.',
      },
    });
    await outbox(tx, {
      scopeId: scope.id, eventType: 'CLAIM_NEEDS_REVIEW', dedupeKey: `claim-review:${p.id}:${claim.revision + 1}`,
      payload: { scopeId: scope.id, claimId: p.id },
    });
  }
  return rejected.length;
}

export const CLAIM_REVIEW_DAYS = 7;

/**
 * BR-31: a claim pending longer than the review threshold releases its
 * reservation and moves to NEEDS_REVIEW. History is kept and both parties are
 * told the money may really have moved, so nobody pays twice. Returns the
 * number of claims moved. Run by the worker; each scope under its own lock.
 */
export async function ageClaims(prisma: { $transaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>; settlementClaim: Tx['settlementClaim'] }, now = new Date()) {
  const cutoff = new Date(now.getTime() - CLAIM_REVIEW_DAYS * 24 * 3600 * 1000);
  const stale = await prisma.settlementClaim.findMany({
    where: { status: 'PENDING', claimedAt: { lt: cutoff } },
    select: { scopeId: true },
    distinct: ['scopeId'],
    take: 500,
  });
  let moved = 0;
  for (const { scopeId } of stale) {
    moved += await prisma.$transaction(async (tx) => {
      await lockScope(tx, scopeId);
      const claims = await tx.settlementClaim.findMany({ where: { scopeId, status: 'PENDING', claimedAt: { lt: cutoff } } });
      for (const c of claims) {
        await tx.settlementClaim.update({
          where: { id: c.id }, data: { status: 'NEEDS_REVIEW', revision: c.revision + 1, updatedAt: new Date() },
        });
        await tx.claimStatusHistory.create({
          data: {
            claimId: c.id, actorUserId: null, fromStatus: 'PENDING', toStatus: 'NEEDS_REVIEW',
            reason: `Not confirmed within ${CLAIM_REVIEW_DAYS} days. The money may have been sent: check together before paying again.`,
          },
        });
        await outbox(tx, {
          scopeId, eventType: 'CLAIM_NEEDS_REVIEW', dedupeKey: `claim-aged:${c.id}:${c.revision + 1}`,
          payload: { scopeId, claimId: c.id, reason: 'AGED' },
        });
      }
      if (claims.length) await bumpScope(tx, scopeId, { type: 'CLAIMS_AGED', count: claims.length });
      return claims.length;
    });
  }
  return moved;
}
