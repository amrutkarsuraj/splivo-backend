import type { Prisma } from '@prisma/client';
import { Errors } from '../http/errors.js';

export type Tx = Prisma.TransactionClient;
export type Role = 'OWNER' | 'ADMIN' | 'MEMBER';

export interface LockedScope {
  id: string;
  kind: 'GROUP' | 'DIRECT';
  status: 'ACTIVE' | 'ARCHIVED' | 'FROZEN';
  revision: number;
  simplify_debts: boolean;
}

/**
 * Locks the scope row for the rest of the transaction. Always lock the scope
 * before any record inside it (TDD §5 lock order). Hidden as 404 if absent.
 */
export async function lockScope(tx: Tx, scopeId: string): Promise<LockedScope> {
  const rows = await tx.$queryRaw<LockedScope[]>`
    SELECT id, kind, status, revision, simplify_debts FROM scopes WHERE id = ${scopeId}::uuid FOR UPDATE`;
  if (rows.length === 0) throw Errors.notFound('SCOPE_NOT_FOUND');
  return rows[0];
}

/**
 * The caller's active membership in a scope. Non-members get 404, not 403, so
 * private groups are never revealed (BR-50). With `roles`, wrong role is 403.
 */
export async function requireMember(tx: Tx, scopeId: string, userId: string, roles?: Role[]) {
  const m = await tx.membership.findUnique({ where: { scopeId_userId: { scopeId, userId } } });
  if (!m || m.status !== 'ACTIVE') throw Errors.notFound('SCOPE_NOT_FOUND');
  if (roles && !roles.includes(m.role as Role)) throw Errors.forbidden('ROLE_REQUIRED');
  return m;
}

export function requireActiveScope(scope: LockedScope): void {
  if (scope.status === 'ARCHIVED') throw Errors.rule('SCOPE_ARCHIVED', 'This group is archived and read-only');
  if (scope.status === 'FROZEN') throw Errors.rule('SCOPE_FROZEN', 'This group is temporarily frozen for reconciliation');
}

export function checkRevision(scope: LockedScope, expected: number | undefined): void {
  if (expected !== undefined && expected !== scope.revision) {
    throw Errors.conflict('REVISION_CONFLICT', 'This group changed. Refresh and try again.', {
      currentRevision: scope.revision,
    });
  }
}

/** One revision per command; appends to the scope change feed for sync. */
export async function bumpScope(tx: Tx, scopeId: string, payload: Prisma.InputJsonObject): Promise<number> {
  const [{ revision }] = await tx.$queryRaw<{ revision: number }[]>`
    UPDATE scopes SET revision = revision + 1 WHERE id = ${scopeId}::uuid RETURNING revision`;
  await tx.scopeChange.create({ data: { scopeId, revision, payload } });
  return revision;
}

/** Private per-user change stream (membership added/removed, friendships). */
export async function pushUserChange(tx: Tx, userId: string, payload: Prisma.InputJsonObject): Promise<number> {
  const rows = await tx.$queryRaw<{ revision: number }[]>`
    INSERT INTO user_sync_state (user_id, revision) VALUES (${userId}::uuid, 1)
    ON CONFLICT (user_id) DO UPDATE SET revision = user_sync_state.revision + 1
    RETURNING revision`;
  const revision = rows[0].revision;
  await tx.userChange.create({ data: { userId, revision, payload } });
  return revision;
}

const OPEN_CLAIM_STATUSES = ['INITIATED', 'PENDING', 'NEEDS_REVIEW'];

/**
 * BR-06/BR-37: a member may leave or be removed only with a zero confirmed
 * balance, no direct-mode obligations, no open claims and no open disputes.
 */
export async function assertMemberSettled(tx: Tx, scopeId: string, membershipId: string, userId: string) {
  const balance = await tx.scopeBalance.findUnique({ where: { scopeId_memberId: { scopeId, memberId: membershipId } } });
  if (balance && balance.netPaise !== 0n) {
    throw Errors.rule('MEMBER_HAS_BALANCE', 'Settle this member’s balance first', { netPaise: balance.netPaise.toString() });
  }
  const edges = await tx.obligationEdge.count({
    where: { scopeId, OR: [{ debtorId: membershipId }, { creditorId: membershipId }] },
  });
  if (edges > 0) throw Errors.rule('MEMBER_HAS_OBLIGATIONS', 'Settle this member’s obligations first');
  const claims = await tx.settlementClaim.count({
    where: { scopeId, status: { in: OPEN_CLAIM_STATUSES }, OR: [{ debtorId: membershipId }, { creditorId: membershipId }] },
  });
  if (claims > 0) throw Errors.rule('MEMBER_HAS_OPEN_CLAIMS', 'Resolve pending settlement claims first');
  const disputes = await tx.dispute.count({ where: { scopeId, status: 'OPEN', raisedById: userId } });
  if (disputes > 0) throw Errors.rule('MEMBER_HAS_OPEN_DISPUTES', 'Resolve open disputes first');
}

/** BR-06: archive only when the whole scope is settled. */
export async function assertScopeSettled(tx: Tx, scopeId: string) {
  const unsettled = await tx.scopeBalance.count({ where: { scopeId, netPaise: { not: 0n } } });
  if (unsettled > 0) throw Errors.rule('SCOPE_HAS_BALANCES', 'Everyone must be settled up before archiving');
  if ((await tx.obligationEdge.count({ where: { scopeId } })) > 0) {
    throw Errors.rule('SCOPE_HAS_OBLIGATIONS', 'Everyone must be settled up before archiving');
  }
  if ((await tx.settlementClaim.count({ where: { scopeId, status: { in: OPEN_CLAIM_STATUSES } } })) > 0) {
    throw Errors.rule('SCOPE_HAS_OPEN_CLAIMS', 'Resolve pending settlement claims first');
  }
  if ((await tx.dispute.count({ where: { scopeId, status: 'OPEN' } })) > 0) {
    throw Errors.rule('SCOPE_HAS_OPEN_DISPUTES', 'Resolve open disputes first');
  }
}

export async function hasOpenClaimsOrDisputes(tx: Tx, scopeId: string): Promise<boolean> {
  const claims = await tx.settlementClaim.count({ where: { scopeId, status: { in: OPEN_CLAIM_STATUSES } } });
  const disputes = await tx.dispute.count({ where: { scopeId, status: 'OPEN' } });
  return claims + disputes > 0;
}
