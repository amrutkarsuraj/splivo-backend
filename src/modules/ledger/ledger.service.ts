import { Injectable } from '@nestjs/common';
import {
  assertZeroSum,
  greedyMatch,
  invertEdges,
  negate,
  netFromEdges,
  reduceObligations,
  type Edge,
  type NetVector,
} from '../../common/money/ledger.js';
import { Errors } from '../../common/http/errors.js';
import type { Tx } from '../../common/scope/scope.helpers.js';

export interface PostEventInput {
  scopeId: string;
  /** The scope revision this command was assigned (from bumpScope). */
  revision: number;
  kind: 'EXPENSE' | 'SETTLEMENT' | 'REVERSAL';
  actorUserId: string;
  expenseVersionId?: string;
  claimId?: string;
  reversesEventId?: string;
  reason?: string;
  deltas: NetVector;
  /** Defaults to the deterministic greedy match of `deltas` (BR-23). */
  edges?: Edge[];
}

/**
 * The only writer of ledger tables (TDD §3). Callers must already hold the
 * scope lock (lockScope) inside the same transaction.
 *
 * Each post: append event + entries + edges, update the balance projection,
 * rebuild direct-mode obligation edges, then verify projections against the
 * immutable ledger before the transaction can commit. The database repeats
 * the zero-sum and edge checks at commit (0002/0003 deferred triggers).
 */
@Injectable()
export class LedgerService {
  async post(tx: Tx, input: PostEventInput) {
    assertZeroSum(input.deltas);
    const edges = input.edges ?? greedyMatch(input.deltas);

    const [{ next }] = await tx.$queryRaw<{ next: bigint }[]>`
      SELECT coalesce(max(sequence_no), 0) + 1 AS next FROM ledger_events WHERE scope_id = ${input.scopeId}::uuid`;

    const event = await tx.ledgerEvent.create({
      data: {
        scopeId: input.scopeId,
        sequenceNo: next,
        kind: input.kind,
        expenseVersionId: input.expenseVersionId,
        claimId: input.claimId,
        reversesEventId: input.reversesEventId,
        actorUserId: input.actorUserId,
        reason: input.reason,
      },
    });

    const entries = [...input.deltas].filter(([, d]) => d !== 0n);
    if (entries.length) {
      await tx.ledgerEntry.createMany({
        data: entries.map(([memberId, deltaPaise]) => ({ eventId: event.id, scopeId: input.scopeId, memberId, deltaPaise })),
      });
    }
    if (edges.length) {
      await tx.eventEdge.createMany({
        data: edges.map((e) => ({ eventId: event.id, scopeId: input.scopeId, ...e })),
      });
    }

    for (const [memberId, delta] of entries) {
      await tx.$executeRaw`
        INSERT INTO scope_balances (scope_id, member_id, net_paise, revision, updated_at)
        VALUES (${input.scopeId}::uuid, ${memberId}::uuid, ${delta}, ${input.revision}, now())
        ON CONFLICT (scope_id, member_id) DO UPDATE
          SET net_paise = scope_balances.net_paise + EXCLUDED.net_paise,
              revision = EXCLUDED.revision, updated_at = now()`;
    }

    await this.rebuildObligations(tx, input.scopeId, input.revision);
    await this.verify(tx, input.scopeId);
    return event;
  }

  /** BR-20/BR-34: exact negation of an event's entries; edges inverted. */
  async reverse(tx: Tx, args: { scopeId: string; revision: number; eventId: string; actorUserId: string; reason: string }) {
    const original = await tx.ledgerEvent.findUnique({
      where: { id: args.eventId },
      include: { entries: true, edges: true, reversedBy: true },
    });
    if (!original || original.scopeId !== args.scopeId) throw Errors.notFound('EVENT_NOT_FOUND');
    if (original.reversedBy) throw Errors.conflict('ALREADY_REVERSED', 'This entry was already reversed');
    if (original.kind === 'REVERSAL') throw Errors.rule('CANNOT_REVERSE_REVERSAL');

    const deltas: NetVector = new Map(original.entries.map((e) => [e.memberId, e.deltaPaise]));
    const edges = original.edges.map((e) => ({ debtorId: e.debtorId, creditorId: e.creditorId, amountPaise: e.amountPaise }));
    return this.post(tx, {
      scopeId: args.scopeId,
      revision: args.revision,
      kind: 'REVERSAL',
      actorUserId: args.actorUserId,
      reversesEventId: original.id,
      reason: args.reason,
      deltas: negate(deltas),
      edges: invertEdges(edges),
    });
  }

  /** BR-23: residual direct-mode edges from every event edge in the scope. */
  private async rebuildObligations(tx: Tx, scopeId: string, revision: number) {
    const all = await tx.eventEdge.findMany({ where: { scopeId } });
    const reduced = reduceObligations(all.map((e) => ({ debtorId: e.debtorId, creditorId: e.creditorId, amountPaise: e.amountPaise })));
    await tx.obligationEdge.deleteMany({ where: { scopeId } });
    if (reduced.length) {
      await tx.obligationEdge.createMany({ data: reduced.map((e) => ({ scopeId, revision, ...e })) });
    }
  }

  /**
   * Projection check before commit: scope_balances must equal the sum of
   * entries, and obligation edges must reproduce the same nets. A mismatch
   * aborts the whole command (TDD §5 recovery: never write a wrong balance).
   */
  private async verify(tx: Tx, scopeId: string) {
    const mismatches = await tx.$queryRaw<{ member_id: string }[]>`
      SELECT member_id FROM balance_mismatches WHERE scope_id = ${scopeId}::uuid`;
    if (mismatches.length) throw new Error(`Ledger projection mismatch in scope ${scopeId}`);

    const balances = await tx.scopeBalance.findMany({ where: { scopeId, netPaise: { not: 0n } } });
    const obligations = await tx.obligationEdge.findMany({ where: { scopeId } });
    const fromEdges = netFromEdges(obligations);
    const same =
      balances.length === fromEdges.size && balances.every((b) => fromEdges.get(b.memberId) === b.netPaise);
    if (!same) throw new Error(`Obligation edges do not reproduce balances in scope ${scopeId}`);
  }
}
