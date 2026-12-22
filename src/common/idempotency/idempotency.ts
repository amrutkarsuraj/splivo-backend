import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { Errors } from '../http/errors.js';
import type { Tx } from '../scope/scope.helpers.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * BR-14: same actor + operation key + same payload returns the original
 * response; a changed payload under the same key is rejected (409, T31).
 *
 * Runs inside the caller's transaction. The key row is inserted first, so a
 * concurrent duplicate blocks on the unique index until the first commits.
 */
export async function withIdempotency<T>(
  tx: Tx,
  actorId: string,
  operationKey: string | undefined,
  intent: { op: string; payload: unknown },
  run: () => Promise<T>,
): Promise<T> {
  if (!operationKey || !UUID_RE.test(operationKey)) {
    throw Errors.badRequest('IDEMPOTENCY_KEY_REQUIRED', 'Send a UUID Idempotency-Key header');
  }
  const payloadHash = hashIntent(intent);
  const inserted = await tx.$executeRaw`
    INSERT INTO idempotency_keys (actor_id, operation_key, payload_hash, response)
    VALUES (${actorId}::uuid, ${operationKey}::uuid, ${payloadHash}, '{"pending":true}'::jsonb)
    ON CONFLICT (actor_id, operation_key) DO NOTHING`;

  if (inserted === 0) {
    const existing = await tx.idempotencyKey.findUniqueOrThrow({
      where: { actorId_operationKey: { actorId, operationKey } },
    });
    if (existing.payloadHash !== payloadHash) {
      throw Errors.conflict('IDEMPOTENCY_KEY_REUSED', 'This operation key was already used for a different request');
    }
    return existing.response as T;
  }

  const result = await run();
  await tx.idempotencyKey.update({
    where: { actorId_operationKey: { actorId, operationKey } },
    data: { response: JSON.parse(JSON.stringify(result)) as Prisma.InputJsonValue },
  });
  return result;
}

export function hashIntent(value: unknown): string {
  return createHash('sha256').update(stableStringify(value)).digest('hex');
}

function stableStringify(v: unknown): string {
  if (typeof v === 'bigint') return JSON.stringify(v.toString());
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`)
    .join(',')}}`;
}
