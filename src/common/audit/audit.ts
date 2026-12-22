import type { Prisma } from '@prisma/client';
import type { Actor } from '../http/request-context.js';
import type { Tx } from '../scope/scope.helpers.js';

/** Append-only audit (no secrets, no tokens, minimal personal data). */
export function audit(
  tx: Tx,
  actor: Actor,
  entry: { action: string; targetType: string; targetId?: string; reason?: string; metadata?: Prisma.InputJsonObject },
) {
  return tx.auditEntry.create({
    data: {
      userId: actor.userId,
      action: entry.action,
      targetType: entry.targetType,
      targetId: entry.targetId,
      requestId: actor.requestId,
      reason: entry.reason,
      metadata: entry.metadata ?? {},
    },
  });
}

/**
 * Transactional outbox: written in the same transaction, dispatched by the
 * worker after commit. Never a financial source. `dedupeKey` makes it once-only.
 */
export function outbox(
  tx: Tx,
  e: { scopeId?: string; eventType: string; dedupeKey: string; payload: Prisma.InputJsonObject },
) {
  return tx.outbox.create({ data: e });
}
