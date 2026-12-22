import type { Outbox } from '@prisma/client';
import type { Tx } from '../common/scope/scope.helpers.js';
import type { NotificationPayload } from '../modules/notifications/notifications.service.js';

export interface RenderedNotification {
  userId: string;
  kind: string;
  payload: NotificationPayload;
}

type P = Record<string, string | null | undefined>;
const name = (u: { displayName: string | null } | null | undefined) => u?.displayName?.trim() || 'Someone';

/**
 * Outbox event → who is told what (BR-47). Only affected people, never the
 * actor, and no amounts in the text, since it may appear on a lock screen.
 * Routes are re-authorised by the app when opened.
 */
export async function renderOutbox(tx: Tx, row: Outbox): Promise<RenderedNotification[]> {
  const p = (row.payload ?? {}) as P;
  const scopeId = row.scopeId ?? p.scopeId ?? null;
  const scope = scopeId
    ? await tx.scope.findUnique({ where: { id: scopeId }, include: { group: true, memberships: { include: { user: true } } } })
    : null;
  const titleFor = (userId: string) =>
    scope?.group?.name ?? name(scope?.memberships.find((m) => m.userId !== userId)?.user) ?? 'Splivo';
  const scopeRoute = scope ? (scope.kind === 'GROUP' ? `/groups/${scope.id}` : `/scopes/${scope.id}`) : '/home';
  const userOf = (membershipId: string) => scope?.memberships.find((m) => m.id === membershipId);
  const actorName = async (userId?: string | null) =>
    userId ? name(await tx.user.findUnique({ where: { id: userId } })) : 'Someone';
  const to = (userIds: Iterable<string>, actorId: string | null | undefined, make: (uid: string) => Omit<NotificationPayload, 'scopeId'>) =>
    [...new Set(userIds)]
      .filter((u) => u !== actorId)
      .map((userId) => ({ userId, kind: row.eventType, payload: { scopeId, ...make(userId) } }));

  switch (row.eventType) {
    case 'EXPENSE_CREATED':
    case 'EXPENSE_UPDATED':
    case 'EXPENSE_REVERSED': {
      const v = await tx.expenseVersion.findFirst({
        where: { expenseId: p.expenseId! },
        orderBy: { versionNo: 'desc' },
        include: { payers: true, shares: true },
      });
      if (!v) return [];
      const verb = { EXPENSE_CREATED: 'added', EXPENSE_UPDATED: 'edited', EXPENSE_REVERSED: 'reversed' }[row.eventType];
      const who = await actorName(p.actorUserId);
      const involved = [...v.payers, ...v.shares].map((x) => userOf(x.memberId)?.userId).filter((u): u is string => !!u);
      return to(involved, p.actorUserId, (uid) => ({
        title: titleFor(uid), body: `${who} ${verb} “${v.title}”`, route: `/expenses/${p.expenseId}`,
        targetType: 'expense', targetId: p.expenseId!,
      }));
    }

    case 'CLAIM_SUBMITTED':
    case 'CLAIM_CONFIRMED':
    case 'CLAIM_REJECTED':
    case 'CLAIM_CANCELLED':
    case 'CLAIM_NEEDS_REVIEW':
    case 'CLAIM_REVERSAL_REQUESTED':
    case 'CLAIM_REVERSAL_DECLINED':
    case 'CLAIM_REVERSED': {
      const c = await tx.settlementClaim.findUnique({ where: { id: p.claimId! } });
      if (!c) return [];
      const debtor = userOf(c.debtorId);
      const creditor = userOf(c.creditorId);
      if (!debtor || !creditor) return [];
      const d = name(debtor.user);
      const cr = name(creditor.user);
      const [recipients, body]: [string[], string] = {
        CLAIM_SUBMITTED: [[creditor.userId], `${d} says they paid you. Check and confirm.`],
        CLAIM_CONFIRMED: [[debtor.userId], `${cr} confirmed your payment.`],
        CLAIM_REJECTED: [[debtor.userId], `${cr} said they didn’t receive your payment.`],
        CLAIM_CANCELLED: [[creditor.userId], `${d} cancelled a payment record.`],
        CLAIM_NEEDS_REVIEW: [[debtor.userId, creditor.userId], p.reason === 'AGED'
          ? 'A payment has waited 7 days for confirmation. Check it together.'
          : 'A payment needs review because balances changed.'],
        CLAIM_REVERSAL_REQUESTED: [[debtor.userId, creditor.userId], `${await actorName(p.actorUserId)} asked to undo a settlement.`],
        CLAIM_REVERSAL_DECLINED: [[debtor.userId, creditor.userId], 'A request to undo a settlement was declined.'],
        CLAIM_REVERSED: [[debtor.userId, creditor.userId], 'A settlement was undone by agreement.'],
      }[row.eventType] as [string[], string];
      return to(recipients, p.actorUserId, (uid) => ({
        title: titleFor(uid), body, route: `/claims/${c.id}`, targetType: 'claim', targetId: c.id,
      }));
    }

    case 'PAYMENT_REMINDER': {
      const debtor = p.debtorMembershipId ? userOf(p.debtorMembershipId) : undefined;
      if (!debtor) return [];
      const who = await actorName(p.actorUserId);
      return to([debtor.userId], p.actorUserId, (uid) => ({
        title: titleFor(uid), body: `${who} sent a reminder to settle up when you can.`,
        route: `/scopes/${scopeId}/settle?to=${p.creditorMembershipId ?? ''}`, targetType: 'scope', targetId: scopeId!,
      }));
    }

    case 'MEMBER_JOINED': {
      if (!scope) return [];
      const joined = name(scope.memberships.find((m) => m.userId === p.userId)?.user);
      const others = scope.memberships.filter((m) => m.status === 'ACTIVE').map((m) => m.userId);
      return to(others, p.userId, (uid) => ({ title: titleFor(uid), body: `${joined} joined the group.`, route: scopeRoute }));
    }

    case 'MEMBER_REMOVED':
      return p.userId
        ? to([p.userId], null, (uid) => ({ title: titleFor(uid), body: 'You were removed from this group.', route: '/groups' }))
        : [];

    case 'OWNERSHIP_TRANSFER_REQUESTED':
      return p.toUserId
        ? to([p.toUserId], null, (uid) => ({ title: titleFor(uid), body: 'You were asked to become the group owner.', route: scopeRoute }))
        : [];

    case 'FRIEND_ADDED': {
      if (!p.inviterId) return [];
      const who = await actorName(p.acceptedBy);
      return to([p.inviterId], p.acceptedBy, () => ({
        title: 'Splivo', body: `${who} accepted your friend invite.`, route: '/home/friends',
      }));
    }

    case 'RECURRING_DUE': {
      if (!p.ownerId) return [];
      const count = Number((row.payload as { count?: number }).count ?? 1);
      const what = p.title ? `“${p.title}”` : 'A recurring item';
      return to([p.ownerId], null, (uid) => ({
        title: scope ? titleFor(uid) : 'Personal',
        body: count > 1 ? `${count} drafts of ${what} are ready. Review and add them.` : `${what} is due. Review and add it.`,
        route: `/schedules/${p.scheduleId}`, targetType: 'schedule', targetId: p.scheduleId!,
      }));
    }

    case 'SCHEDULE_PAUSED': {
      if (!p.ownerId) return [];
      const why = p.reason === 'SCOPE_INACTIVE' ? 'the group is no longer active' : p.reason === 'CATEGORY_INACTIVE'
        ? 'its category is no longer available' : 'someone on it is no longer in the group';
      return to([p.ownerId], null, (uid) => ({
        title: titleFor(uid), body: `“${p.title ?? 'A schedule'}” was paused because ${why}. Edit it to continue.`,
        route: `/schedules/${p.scheduleId}`, targetType: 'schedule', targetId: p.scheduleId!,
      }));
    }

    case 'EXPORT_READY':
    case 'EXPORT_FAILED':
      return p.ownerId
        ? to([p.ownerId], null, () => ({
            title: 'Splivo',
            body: row.eventType === 'EXPORT_READY' ? 'Your CSV export is ready to download.' : 'Your CSV export could not be created.',
            route: '/exports', targetType: 'export', targetId: p.exportId!,
          }))
        : [];

    case 'SUPPORT_REPLY':
    case 'TICKET_RESOLVED':
      return p.ownerId
        ? to([p.ownerId], null, () => ({
            title: 'Splivo support',
            body: row.eventType === 'SUPPORT_REPLY' ? 'Support replied to your request.' : 'Your support request was resolved.',
            route: `/help/tickets/${p.ticketId}`, targetType: 'ticket', targetId: p.ticketId!,
          }))
        : [];

    case 'DISPUTE_OPENED': {
      const userIds = (row.payload as { userIds?: string[] }).userIds ?? [];
      const who = await actorName(p.actorId);
      const route = p.record === 'expense' ? `/expenses/${p.recordId}` : `/claims/${p.recordId}`;
      return to(userIds, p.actorId, (uid) => ({
        title: titleFor(uid),
        body: `${who} raised a dispute about ${p.record === 'expense' ? 'an expense' : 'a settlement'}. Balances have not changed.`,
        route, targetType: p.record === 'expense' ? 'expense' : 'claim', targetId: p.recordId!,
      }));
    }

    case 'DISPUTE_RESOLVED': {
      const userIds = (row.payload as { userIds?: string[] }).userIds ?? [];
      const outcome = p.outcome === 'RESOLVED' ? 'resolved' : 'closed without changes';
      return to([...userIds, ...(p.ownerId ? [p.ownerId] : [])], null, (uid) => ({
        title: titleFor(uid),
        body: `A dispute was ${outcome}. Balances only change if the people involved make a correction.`,
        route: uid === p.ownerId ? `/help/tickets/${p.ticketId}` : scopeRoute, targetType: 'ticket', targetId: p.ticketId!,
      }));
    }

    case 'SCOPE_FROZEN':
    case 'SCOPE_UNFROZEN':
      return scope
        ? to(scope.memberships.filter((m) => m.status === 'ACTIVE').map((m) => m.userId), null, (uid) => ({
            title: titleFor(uid),
            body: row.eventType === 'SCOPE_FROZEN'
              ? 'This ledger is temporarily read-only while we check it. Nothing has been changed.'
              : 'This ledger is open for changes again.',
            route: scopeRoute, targetType: 'scope', targetId: scope.id,
          }))
        : [];

    case 'ACCOUNT_REQUEST_UPDATED': {
      if (!p.ownerId) return [];
      const what = p.kind === 'DELETE' ? 'account deletion request' : 'data copy request';
      const state = p.status === 'IN_REVIEW' ? 'is being reviewed' : p.status === 'COMPLETED' ? 'is complete' : 'was declined';
      return to([p.ownerId], null, () => ({
        title: 'Splivo', body: `Your ${what} ${state}.`, route: '/settings/privacy', targetType: 'account_request', targetId: p.requestId!,
      }));
    }

    default:
      return [];
  }
}
