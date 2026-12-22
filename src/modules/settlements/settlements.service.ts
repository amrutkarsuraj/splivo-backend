import { Injectable } from '@nestjs/common';
import { audit, outbox } from '../../common/audit/audit.js';
import { Errors } from '../../common/http/errors.js';
import { assertNotPaused } from '../../common/flags/flags.js';
import type { Actor } from '../../common/http/request-context.js';
import { withIdempotency } from '../../common/idempotency/idempotency.js';
import { claimable, outstanding, settlementDeltas } from '../../common/money/ledger.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import {
  bumpScope,
  checkRevision,
  lockScope,
  requireActiveScope,
  requireMember,
  type LockedScope,
  type Tx,
} from '../../common/scope/scope.helpers.js';
import { todayIn } from '../expenses/expense.calc.js';
import { displayNameOf } from '../groups/groups.service.js';
import { LedgerService } from '../ledger/ledger.service.js';
import { reservationState, revalidateClaims } from './claim-reservations.js';
import type {
  ClaimActionDto,
  CreateClaimDto,
  ListClaimsQuery,
  RecordReceivedDto,
  RejectClaimDto,
  ReversalRequestDto,
  SubmitClaimDto,
} from './settlements.dto.js';

type ClaimStatus = 'INITIATED' | 'PENDING' | 'CONFIRMED' | 'CANCELLED' | 'REJECTED' | 'NEEDS_REVIEW' | 'REVERSED';
const OPEN: ClaimStatus[] = ['INITIATED', 'PENDING', 'NEEDS_REVIEW'];
const iso = (d: Date) => d.toISOString().slice(0, 10);

/**
 * M25 – M29, BR-24 – BR-31, BR-35. A settlement records money paid outside
 * the app. Nothing posts to the ledger until the named receiver confirms, or
 * the receiver records it themselves (recordReceived).
 */
@Injectable()
export class SettlementsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
  ) {}

  /** M25: who the caller can pay in this scope, how much is owed and how much is still claimable. */
  options(userId: string, scopeId: string) {
    return this.prisma.$transaction(async (tx) => {
      const me = await requireMember(tx, scopeId, userId);
      const scope = await tx.scope.findUniqueOrThrow({
        where: { id: scopeId },
        include: { memberships: { where: { status: 'ACTIVE' }, include: { user: true }, orderBy: { joinedAt: 'asc' } } },
      });
      const locked = { id: scope.id, simplify_debts: scope.simplifyDebts };
      const state = await reservationState(tx, locked);
      const balances = await tx.scopeBalance.findMany({ where: { scopeId } });
      const edges = (await tx.obligationEdge.findMany({ where: { scopeId } })).map((e) => ({
        debtorId: e.debtorId, creditorId: e.creditorId, amountPaise: e.amountPaise,
      }));
      const confirmed = new Map(balances.map((b) => [b.memberId, b.netPaise]));

      const receivers = scope.memberships
        .filter((m) => m.id !== me.id)
        .map((m) => {
          const owed = outstanding(state.mode, confirmed, edges, me.id, m.id);
          return {
            membershipId: m.id,
            displayName: displayNameOf(m.user),
            // BR-25: shown only to someone who owes this person.
            upiId: owed > 0n ? m.user.upiId : null,
            outstandingPaise: owed,
            availablePaise: claimable(state, me.id, m.id),
          };
        })
        .filter((r) => r.outstandingPaise > 0n)
        .map((r) => ({ ...r, outstandingPaise: r.outstandingPaise.toString(), availablePaise: r.availablePaise.toString() }));

      // M42: people who owe the caller, for reminders.
      const debtors = scope.memberships
        .filter((m) => m.id !== me.id)
        .map((m) => ({ m, owed: outstanding(state.mode, confirmed, edges, m.id, me.id) }))
        .filter((x) => x.owed > 0n)
        .map(({ m, owed }) => ({
          membershipId: m.id,
          displayName: displayNameOf(m.user),
          outstandingPaise: owed.toString(),
          // What the receiver can record as received now (pending claims excluded).
          availablePaise: claimable(state, m.id, me.id).toString(),
        }));

      return {
        scopeId,
        revision: scope.revision,
        mode: state.mode,
        debtors,
        myMembershipId: me.id,
        myNetPaise: (confirmed.get(me.id) ?? 0n).toString(),
        canSettle: scope.status === 'ACTIVE',
        receivers,
      };
    });
  }

  /** M25/M27: create a claim; PENDING reserves capacity under the scope lock (BR-27, T12, T19). */
  create(actor: Actor, scopeId: string, dto: CreateClaimDto, operationKey: string | undefined) {
    return this.prisma.$transaction(async (tx) =>
      withIdempotency(tx, actor.userId, operationKey, { op: 'claim.create', payload: { scopeId, dto } }, async () => {
        const scope = await lockScope(tx, scopeId);
        const me = await requireMember(tx, scopeId, actor.userId);
        requireActiveScope(scope);
        checkRevision(scope, dto.expectedRevision);
        const creditor = await tx.membership.findFirst({ where: { id: dto.creditorMembershipId, scopeId, status: 'ACTIVE' } });
        if (!creditor || creditor.id === me.id) throw Errors.rule('RECEIVER_INVALID', 'Choose someone in this group you owe');
        const amount = BigInt(dto.amountPaise);
        const paidDate = await this.paidDate(tx, actor.userId, dto.paidDate);

        await this.assertFits(tx, scope, me.id, creditor.id, amount);
        const stage = dto.stage ?? 'PENDING';
        const claim = await tx.settlementClaim.create({
          data: {
            scopeId, debtorId: me.id, creditorId: creditor.id, amountPaise: amount, method: dto.method, status: stage,
            paidDate, paymentReference: dto.reference?.trim() || null, claimedAt: stage === 'PENDING' ? new Date() : null,
          },
        });
        await tx.claimStatusHistory.create({ data: { claimId: claim.id, actorUserId: actor.userId, fromStatus: null, toStatus: stage } });
        await bumpScope(tx, scopeId, { type: 'CLAIM_CREATED', claimId: claim.id });
        await audit(tx, actor, { action: 'CLAIM_CREATE', targetType: 'settlement_claim', targetId: claim.id, metadata: { stage } });
        if (stage === 'PENDING') await this.notify(tx, scopeId, 'CLAIM_SUBMITTED', claim.id, 1, actor.userId);
        return this.detailIn(tx, claim.id, actor.userId);
      }),
    );
  }

  /**
   * BR-26a: the receiver records a payment they received ("Priya paid me ₹3,000 in
   * cash"). The receiver is the one who would confirm anyway, so it posts at
   * once: same scope lock, same limit (never more than is owed after pending
   * claims), same ledger event as a confirmation. The payer is notified and can
   * report a problem; undoing still needs both people (BR-35).
   */
  recordReceived(actor: Actor, scopeId: string, dto: RecordReceivedDto, operationKey: string | undefined) {
    return this.prisma.$transaction(async (tx) =>
      withIdempotency(tx, actor.userId, operationKey, { op: 'claim.received', payload: { scopeId, dto } }, async () => {
        const scope = await lockScope(tx, scopeId);
        const me = await requireMember(tx, scopeId, actor.userId);
        requireActiveScope(scope);
        checkRevision(scope, dto.expectedRevision);
        const debtor = await tx.membership.findFirst({ where: { id: dto.debtorMembershipId, scopeId, status: 'ACTIVE' } });
        if (!debtor || debtor.id === me.id) throw Errors.rule('PAYER_INVALID', 'Choose someone in this group who owes you');
        const amount = BigInt(dto.amountPaise);
        const paidDate = await this.paidDate(tx, actor.userId, dto.paidDate);
        await this.assertFits(tx, scope, debtor.id, me.id, amount, 'receiver');

        const claim = await tx.settlementClaim.create({
          data: {
            scopeId, debtorId: debtor.id, creditorId: me.id, amountPaise: amount, method: dto.method, status: 'PENDING',
            paidDate, paymentReference: dto.reference?.trim() || null, claimedAt: new Date(),
          },
        });
        await tx.claimStatusHistory.create({
          data: { claimId: claim.id, actorUserId: actor.userId, fromStatus: null, toStatus: 'PENDING', reason: 'Recorded by the receiver' },
        });
        const revision = await bumpScope(tx, scopeId, { type: 'CLAIM_CONFIRMED', claimId: claim.id });
        await this.ledger.post(tx, {
          scopeId, revision, kind: 'SETTLEMENT', actorUserId: actor.userId, claimId: claim.id,
          deltas: settlementDeltas(debtor.id, me.id, amount),
        });
        await this.move(tx, actor, claim, 'CONFIRMED', 'Recorded by the receiver', { decisionAt: new Date() });
        await revalidateClaims(tx, scope, actor.userId);
        await audit(tx, actor, { action: 'CLAIM_RECORD_RECEIVED', targetType: 'settlement_claim', targetId: claim.id });
        await this.notify(tx, scopeId, 'CLAIM_CONFIRMED', claim.id, claim.revision + 1, actor.userId);
        return this.detailIn(tx, claim.id, actor.userId);
      }),
    );
  }

  /** M27: "I have paid" after a hand-off, or resubmission after review (BR-31). */
  submit(actor: Actor, claimId: string, dto: SubmitClaimDto, operationKey: string | undefined) {
    return this.prisma.$transaction(async (tx) =>
      withIdempotency(tx, actor.userId, operationKey, { op: 'claim.submit', payload: { claimId, dto } }, async () => {
        const { scope, me, claim } = await this.lockClaim(tx, actor, claimId);
        this.requireParty(claim.debtorId, me.id, 'Only the person who paid can submit this');
        this.requireStatus(claim, ['INITIATED', 'NEEDS_REVIEW'], 'This payment is not waiting to be submitted');
        this.checkClaimRevision(claim, dto.expectedRevision);
        requireActiveScope(scope);
        await this.assertFits(tx, scope, claim.debtorId, claim.creditorId, claim.amountPaise);
        const paidDate = dto.paidDate ? await this.paidDate(tx, actor.userId, dto.paidDate) : claim.paidDate;

        await this.move(tx, actor, claim, 'PENDING', dto.reason, {
          claimedAt: new Date(), paidDate, paymentReference: dto.reference?.trim() || claim.paymentReference,
        });
        await bumpScope(tx, scope.id, { type: 'CLAIM_SUBMITTED', claimId });
        await this.notify(tx, scope.id, 'CLAIM_SUBMITTED', claimId, claim.revision + 1, actor.userId);
        return this.detailIn(tx, claimId, actor.userId);
      }),
    );
  }

  /** The payer withdraws a claim the receiver has not confirmed; the reservation is released. */
  cancel(actor: Actor, claimId: string, dto: ClaimActionDto, operationKey: string | undefined) {
    return this.prisma.$transaction(async (tx) =>
      withIdempotency(tx, actor.userId, operationKey, { op: 'claim.cancel', payload: { claimId, dto } }, async () => {
        const { scope, me, claim } = await this.lockClaim(tx, actor, claimId);
        this.requireParty(claim.debtorId, me.id, 'Only the person who paid can cancel this');
        this.requireStatus(claim, OPEN, 'This payment can no longer be cancelled');
        this.checkClaimRevision(claim, dto.expectedRevision);

        await this.move(tx, actor, claim, 'CANCELLED', dto.reason, { decisionAt: new Date() });
        await bumpScope(tx, scope.id, { type: 'CLAIM_CANCELLED', claimId });
        await this.notify(tx, scope.id, 'CLAIM_CANCELLED', claimId, claim.revision + 1, actor.userId);
        return this.detailIn(tx, claimId, actor.userId);
      }),
    );
  }

  /**
   * M28 / BR-29: only the named receiver confirms. Re-checks the claim against
   * every other reservation, then posts the settlement event exactly once.
   * Repeating a confirmation returns the existing posting (T13).
   */
  confirm(actor: Actor, claimId: string, dto: ClaimActionDto, operationKey: string | undefined) {
    return this.prisma.$transaction(async (tx) =>
      withIdempotency(tx, actor.userId, operationKey, { op: 'claim.confirm', payload: { claimId, dto } }, async () => {
        const { scope, me, claim } = await this.lockClaim(tx, actor, claimId);
        this.requireParty(claim.creditorId, me.id, 'Only the person who received the money can confirm it');
        if (claim.status === 'CONFIRMED' || claim.status === 'REVERSED') return this.detailIn(tx, claimId, actor.userId);
        this.requireStatus(claim, ['PENDING'], 'Only a pending payment can be confirmed');
        this.checkClaimRevision(claim, dto.expectedRevision);
        requireActiveScope(scope);

        const state = await reservationState(tx, scope);
        if (!state.accepted.some((c) => c.id === claimId)) {
          throw Errors.rule('CLAIM_EXCEEDS_AVAILABLE', 'Balances changed. This payment is more than is now owed.');
        }
        const revision = await bumpScope(tx, scope.id, { type: 'CLAIM_CONFIRMED', claimId });
        await this.ledger.post(tx, {
          scopeId: scope.id, revision, kind: 'SETTLEMENT', actorUserId: actor.userId, claimId,
          deltas: settlementDeltas(claim.debtorId, claim.creditorId, claim.amountPaise),
        });
        await this.move(tx, actor, claim, 'CONFIRMED', undefined, { decisionAt: new Date() });
        await revalidateClaims(tx, scope, actor.userId);
        await audit(tx, actor, { action: 'CLAIM_CONFIRM', targetType: 'settlement_claim', targetId: claimId });
        await this.notify(tx, scope.id, 'CLAIM_CONFIRMED', claimId, claim.revision + 1, actor.userId);
        return this.detailIn(tx, claimId, actor.userId);
      }),
    );
  }

  /** M28: the receiver did not get the money. Balances do not change. */
  reject(actor: Actor, claimId: string, dto: RejectClaimDto, operationKey: string | undefined) {
    return this.prisma.$transaction(async (tx) =>
      withIdempotency(tx, actor.userId, operationKey, { op: 'claim.reject', payload: { claimId, dto } }, async () => {
        const { scope, me, claim } = await this.lockClaim(tx, actor, claimId);
        this.requireParty(claim.creditorId, me.id, 'Only the person who would receive the money can reject it');
        this.requireStatus(claim, ['PENDING', 'NEEDS_REVIEW'], 'Only a pending payment can be rejected');
        this.checkClaimRevision(claim, dto.expectedRevision);
        const reason = dto.reason.trim();

        await this.move(tx, actor, claim, 'REJECTED', reason, { decisionAt: new Date(), decisionReason: reason });
        await bumpScope(tx, scope.id, { type: 'CLAIM_REJECTED', claimId });
        await audit(tx, actor, { action: 'CLAIM_REJECT', targetType: 'settlement_claim', targetId: claimId, reason });
        await this.notify(tx, scope.id, 'CLAIM_REJECTED', claimId, claim.revision + 1, actor.userId);
        return this.detailIn(tx, claimId, actor.userId);
      }),
    );
  }

  /** BR-35: either party asks to undo a confirmed settlement; the other must approve. */
  requestReversal(actor: Actor, claimId: string, dto: ReversalRequestDto, operationKey: string | undefined) {
    return this.prisma.$transaction(async (tx) =>
      withIdempotency(tx, actor.userId, operationKey, { op: 'claim.reversal.request', payload: { claimId, dto } }, async () => {
        const { scope, me, claim } = await this.lockClaim(tx, actor, claimId);
        if (me.id !== claim.debtorId && me.id !== claim.creditorId) {
          throw Errors.forbidden('NOT_A_PARTY', 'Only the two people in this payment can ask to undo it');
        }
        this.requireStatus(claim, ['CONFIRMED'], 'Only a confirmed payment can be undone');
        requireActiveScope(scope);
        const reason = dto.reason.trim();
        // Checked under the scope lock, so the partial unique index is only a backstop.
        if (await tx.claimReversalRequest.findFirst({ where: { claimId, status: 'PENDING' } })) {
          throw Errors.conflict('REVERSAL_ALREADY_REQUESTED', 'An undo request is already waiting');
        }
        const request = await tx.claimReversalRequest.create({ data: { claimId, requestedById: actor.userId, reason } });
        const requestId = request.id;
        await tx.claimReversalApproval.create({ data: { requestId, userId: actor.userId, approved: true } });
        await bumpScope(tx, scope.id, { type: 'CLAIM_REVERSAL_REQUESTED', claimId });
        await audit(tx, actor, { action: 'CLAIM_REVERSAL_REQUEST', targetType: 'settlement_claim', targetId: claimId, reason });
        await this.notify(tx, scope.id, 'CLAIM_REVERSAL_REQUESTED', claimId, requestId, actor.userId);
        return this.detailIn(tx, claimId, actor.userId);
      }),
    );
  }

  /**
   * BR-35: the other party approves (posts the exact opposite once) or
   * declines. The requester declining withdraws the request.
   */
  decideReversal(actor: Actor, requestId: string, approve: boolean, operationKey: string | undefined) {
    return this.prisma.$transaction(async (tx) =>
      withIdempotency(tx, actor.userId, operationKey, { op: 'claim.reversal.decide', payload: { requestId, approve } }, async () => {
        const found = await tx.claimReversalRequest.findUnique({ where: { id: requestId } });
        if (!found) throw Errors.notFound('REVERSAL_REQUEST_NOT_FOUND');
        const { scope, me, claim } = await this.lockClaim(tx, actor, found.claimId).catch(() => {
          throw Errors.notFound('REVERSAL_REQUEST_NOT_FOUND');
        });
        if (me.id !== claim.debtorId && me.id !== claim.creditorId) throw Errors.forbidden('NOT_A_PARTY');
        const request = await tx.claimReversalRequest.findUniqueOrThrow({ where: { id: requestId } });
        if (request.status === 'EXECUTED' && approve) return this.detailIn(tx, claim.id, actor.userId);
        if (request.status !== 'PENDING') throw Errors.rule('REVERSAL_NOT_PENDING', 'This undo request was already decided');
        const isRequester = request.requestedById === actor.userId;

        if (!approve) {
          // Approvals are append-only; the requester already has their row.
          if (!isRequester) await tx.claimReversalApproval.create({ data: { requestId, userId: actor.userId, approved: false } });
          await tx.claimReversalRequest.update({
            where: { id: requestId }, data: { status: isRequester ? 'CANCELLED' : 'REJECTED', resolvedAt: new Date() },
          });
          await bumpScope(tx, scope.id, { type: 'CLAIM_REVERSAL_DECLINED', claimId: claim.id });
          await this.notify(tx, scope.id, 'CLAIM_REVERSAL_DECLINED', claim.id, requestId, actor.userId);
          return this.detailIn(tx, claim.id, actor.userId);
        }

        if (isRequester) throw Errors.rule('APPROVAL_FROM_OTHER_PARTY', 'The other person must approve this');
        requireActiveScope(scope);
        const event = await tx.ledgerEvent.findUniqueOrThrow({ where: { claimId: claim.id } });
        await tx.claimReversalApproval.create({ data: { requestId, userId: actor.userId, approved: true } });
        const revision = await bumpScope(tx, scope.id, { type: 'CLAIM_REVERSED', claimId: claim.id });
        await this.ledger.reverse(tx, { scopeId: scope.id, revision, eventId: event.id, actorUserId: actor.userId, reason: request.reason });
        await this.move(tx, actor, claim, 'REVERSED', request.reason, {});
        await tx.claimReversalRequest.update({ where: { id: requestId }, data: { status: 'EXECUTED', resolvedAt: new Date() } });
        await revalidateClaims(tx, scope, actor.userId);
        await audit(tx, actor, { action: 'CLAIM_REVERSE', targetType: 'settlement_claim', targetId: claim.id, reason: request.reason });
        await this.notify(tx, scope.id, 'CLAIM_REVERSED', claim.id, claim.revision + 1, actor.userId);
        return this.detailIn(tx, claim.id, actor.userId);
      }),
    );
  }

  /** M29 list: newest first. `open` = initiated, pending and needs review. */
  async list(userId: string, scopeId: string, q: ListClaimsQuery) {
    const me = await requireMember(this.prisma, scopeId, userId);
    const rows = await this.prisma.settlementClaim.findMany({
      where: { scopeId, ...(q.status === 'open' ? { status: { in: OPEN } } : {}) },
      include: { debtor: { include: { user: true } }, creditor: { include: { user: true } } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 100,
    });
    return {
      items: rows.map((c) => ({
        claimId: c.id,
        status: c.status,
        revision: c.revision,
        amountPaise: c.amountPaise.toString(),
        method: c.method,
        paidDate: c.paidDate ? iso(c.paidDate) : null,
        createdAt: c.createdAt,
        debtor: { membershipId: c.debtorId, displayName: displayNameOf(c.debtor.user), isMe: c.debtorId === me.id },
        creditor: { membershipId: c.creditorId, displayName: displayNameOf(c.creditor.user), isMe: c.creditorId === me.id },
        awaitingMe: c.status === 'PENDING' && c.creditorId === me.id,
      })),
    };
  }

  detail(userId: string, claimId: string) {
    return this.prisma.$transaction((tx) => this.detailIn(tx, claimId, userId));
  }

  /** M28/M29: timeline, parties and what the caller may do now. */
  private async detailIn(tx: Tx, claimId: string, userId: string) {
    const c = await tx.settlementClaim.findUnique({
      where: { id: claimId },
      include: {
        scope: true,
        debtor: { include: { user: true } },
        creditor: { include: { user: true } },
        history: { include: { actor: true }, orderBy: { createdAt: 'asc' } },
        reversalRequests: { include: { requestedBy: true, approvals: true }, orderBy: { createdAt: 'desc' } },
      },
    });
    if (!c) throw Errors.notFound('CLAIM_NOT_FOUND');
    const me = await requireMember(tx, c.scopeId, userId).catch(() => {
      throw Errors.notFound('CLAIM_NOT_FOUND');
    });
    const active = c.scope.status === 'ACTIVE';
    const isDebtor = c.debtorId === me.id;
    const isCreditor = c.creditorId === me.id;
    const status = c.status as ClaimStatus;
    const pending = c.reversalRequests.find((r) => r.status === 'PENDING');
    const latest = c.reversalRequests[0];

    return {
      claimId: c.id,
      scopeId: c.scopeId,
      status,
      revision: c.revision,
      amountPaise: c.amountPaise.toString(),
      method: c.method,
      paidDate: c.paidDate ? iso(c.paidDate) : null,
      paymentReference: c.paymentReference,
      decisionReason: c.decisionReason,
      createdAt: c.createdAt,
      claimedAt: c.claimedAt,
      decisionAt: c.decisionAt,
      debtor: { membershipId: c.debtorId, displayName: displayNameOf(c.debtor.user), isMe: isDebtor },
      creditor: { membershipId: c.creditorId, displayName: displayNameOf(c.creditor.user), isMe: isCreditor },
      myRole: isDebtor ? 'DEBTOR' : isCreditor ? 'CREDITOR' : 'OBSERVER',
      // BR-26: never "bank verified"; the receiver's word is the only confirmation.
      receiverConfirmed: status === 'CONFIRMED' || status === 'REVERSED',
      canSubmit: isDebtor && active && (status === 'INITIATED' || status === 'NEEDS_REVIEW'),
      canCancel: isDebtor && OPEN.includes(status),
      canConfirm: isCreditor && active && status === 'PENDING',
      canReject: isCreditor && (status === 'PENDING' || status === 'NEEDS_REVIEW'),
      canRequestReversal: (isDebtor || isCreditor) && active && status === 'CONFIRMED' && !pending,
      reversalRequest: latest
        ? {
            requestId: latest.id,
            status: latest.status,
            reason: latest.reason,
            requestedBy: displayNameOf(latest.requestedBy),
            requestedByMe: latest.requestedById === userId,
            createdAt: latest.createdAt,
            canApprove: latest.status === 'PENDING' && active && (isDebtor || isCreditor) && latest.requestedById !== userId,
            canDecline: latest.status === 'PENDING' && (isDebtor || isCreditor),
          }
        : null,
      timeline: c.history.map((h) => ({
        from: h.fromStatus,
        to: h.toStatus,
        by: h.actor ? displayNameOf(h.actor) : 'Splivo',
        reason: h.reason,
        at: h.createdAt,
      })),
    };
  }

  // ───────── helpers ─────────

  private async lockClaim(tx: Tx, actor: Actor, claimId: string) {
    const found = await tx.settlementClaim.findUnique({ where: { id: claimId } });
    if (!found) throw Errors.notFound('CLAIM_NOT_FOUND');
    const scope = await lockScope(tx, found.scopeId);
    const me = await requireMember(tx, scope.id, actor.userId).catch(() => {
      throw Errors.notFound('CLAIM_NOT_FOUND');
    });
    // Re-read after the scope lock: every claim command in this scope is serialized behind it.
    const claim = await tx.settlementClaim.findUniqueOrThrow({ where: { id: claimId } });
    return { scope, me, claim };
  }

  private requireParty(partyMembershipId: string, myMembershipId: string, message: string) {
    if (partyMembershipId !== myMembershipId) throw Errors.forbidden('NOT_ALLOWED_FOR_ROLE', message);
  }

  private requireStatus(claim: { status: string }, allowed: ClaimStatus[], message: string) {
    if (!allowed.includes(claim.status as ClaimStatus)) {
      throw Errors.rule('CLAIM_STATUS_INVALID', message, { status: claim.status });
    }
  }

  private checkClaimRevision(claim: { revision: number }, expected: number) {
    if (claim.revision !== expected) {
      throw Errors.conflict('REVISION_CONFLICT', 'This payment changed. Refresh and check it again.', { currentRevision: claim.revision });
    }
  }

  /** BR-24: positive, and no more than what is still claimable after other pending claims. */
  private async assertFits(
    tx: Tx, scope: LockedScope, debtorId: string, creditorId: string, amount: bigint, side: 'payer' | 'receiver' = 'payer',
  ) {
    const state = await reservationState(tx, scope);
    const available = claimable(state, debtorId, creditorId);
    if (amount > available) {
      const message =
        side === 'payer'
          ? available === 0n ? 'You do not owe this person anything you can settle now' : 'This is more than you owe this person'
          : available === 0n ? 'This person owes you nothing you can record now' : 'This is more than this person owes you';
      throw Errors.rule('CLAIM_EXCEEDS_AVAILABLE', message, { availablePaise: available.toString() });
    }
  }

  private async paidDate(tx: Tx, userId: string, value: string | undefined): Promise<Date> {
    const pref = await tx.preference.findUnique({ where: { userId } });
    const today = todayIn(pref?.timezone ?? 'Asia/Kolkata');
    const date = value ?? today;
    const parsed = new Date(`${date}T00:00:00.000Z`);
    if (Number.isNaN(parsed.getTime()) || iso(parsed) !== date) throw Errors.rule('DATE_INVALID', 'Choose a valid date');
    if (date > today) throw Errors.rule('DATE_IN_FUTURE', 'The payment date cannot be in the future');
    return parsed;
  }

  private async move(
    tx: Tx, actor: Actor, claim: { id: string; status: string; revision: number }, to: ClaimStatus, reason: string | undefined,
    data: { claimedAt?: Date; decisionAt?: Date; decisionReason?: string; paidDate?: Date | null; paymentReference?: string | null },
  ) {
    await tx.settlementClaim.update({
      where: { id: claim.id },
      data: { ...data, status: to, revision: claim.revision + 1, updatedAt: new Date() },
    });
    await tx.claimStatusHistory.create({
      data: { claimId: claim.id, actorUserId: actor.userId, fromStatus: claim.status, toStatus: to, reason: reason?.trim() || null },
    });
  }

  private notify(tx: Tx, scopeId: string, eventType: string, claimId: string, discriminator: number | string, actorUserId?: string) {
    return outbox(tx, {
      scopeId, eventType, dedupeKey: `${eventType.toLowerCase()}:${claimId}:${discriminator}`,
      payload: { scopeId, claimId, actorUserId: actorUserId ?? null },
    });
  }

  /**
   * M42 / BR-47: a gentle reminder from someone who is owed. Only for a real
   * outstanding amount, never when the recipient opted out, and at most once
   * a day and three times a week per debtor in a scope. No amount in the text.
   */
  async remind(actor: Actor, scopeId: string, debtorMembershipId: string) {
    await assertNotPaused(this.prisma, 'pause_reminders', 'Reminders are paused for a short while. Try again later.');
    return this.prisma.$transaction(async (tx) => {
      const scope = await lockScope(tx, scopeId);
      const me = await requireMember(tx, scopeId, actor.userId);
      requireActiveScope(scope);
      const debtor = await tx.membership.findFirst({ where: { id: debtorMembershipId, scopeId, status: 'ACTIVE' } });
      if (!debtor || debtor.id === me.id) throw Errors.rule('DEBTOR_INVALID', 'Choose someone who owes you');
      const { confirmed, edges } = await this.ledgerState(tx, scopeId);
      const owed = outstanding(scope.simplify_debts ? 'SIMPLIFIED' : 'DIRECT', confirmed, edges, debtor.id, me.id);
      if (owed <= 0n) throw Errors.rule('NOTHING_OWED', 'This person doesn’t owe you anything here');
      const pref = await tx.preference.findUnique({ where: { userId: debtor.userId } });
      if (pref && !pref.remindersEnabled) throw Errors.rule('REMINDERS_OFF', 'They have turned off reminders');

      const today = new Date().toISOString().slice(0, 10);
      const dedupeKey = `reminder:${scopeId}:${debtor.id}:${today}`;
      const weekAgo = new Date(Date.now() - 7 * 24 * 3600 * 1000);
      const [todayRow, weekCount] = await Promise.all([
        tx.outbox.findUnique({ where: { dedupeKey } }),
        tx.outbox.count({
          where: { scopeId, eventType: 'PAYMENT_REMINDER', createdAt: { gt: weekAgo }, payload: { path: ['debtorMembershipId'], equals: debtor.id } },
        }),
      ]);
      if (todayRow || weekCount >= 3) {
        throw Errors.tooMany('REMINDER_LIMIT', todayRow ? 'A reminder was already sent today' : 'Three reminders were already sent this week');
      }
      await outbox(tx, {
        scopeId, eventType: 'PAYMENT_REMINDER', dedupeKey,
        payload: { scopeId, debtorMembershipId: debtor.id, creditorMembershipId: me.id, actorUserId: actor.userId },
      });
      await audit(tx, actor, { action: 'PAYMENT_REMINDER', targetType: 'membership', targetId: debtor.id });
      return { sent: true };
    });
  }

  private async ledgerState(tx: Tx, scopeId: string) {
    const balances = await tx.scopeBalance.findMany({ where: { scopeId } });
    const edges = (await tx.obligationEdge.findMany({ where: { scopeId } })).map((e) => ({
      debtorId: e.debtorId, creditorId: e.creditorId, amountPaise: e.amountPaise,
    }));
    return { confirmed: new Map(balances.map((b) => [b.memberId, b.netPaise])), edges };
  }
}
