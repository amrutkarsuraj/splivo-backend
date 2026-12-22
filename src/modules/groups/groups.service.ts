import { Injectable } from '@nestjs/common';
import { audit, outbox } from '../../common/audit/audit.js';
import { Errors, isUniqueViolation } from '../../common/http/errors.js';
import type { Actor } from '../../common/http/request-context.js';
import { withIdempotency } from '../../common/idempotency/idempotency.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import {
  assertMemberSettled,
  assertScopeSettled,
  bumpScope,
  checkRevision,
  hasOpenClaimsOrDisputes,
  lockScope,
  pushUserChange,
  requireActiveScope,
  requireMember,
  type Tx,
} from '../../common/scope/scope.helpers.js';
import type { CreateGroupDto, UpdateGroupDto } from './groups.dto.js';

export function displayNameOf(user: { displayName: string; status: string }): string {
  return user.status === 'ANONYMIZED' ? 'Former member' : user.displayName;
}

@Injectable()
export class GroupsService {
  constructor(private readonly prisma: PrismaService) {}

  /** M11 / BR-04: scope + group + owner membership, atomically and idempotently. */
  create(actor: Actor, dto: CreateGroupDto, operationKey: string | undefined) {
    const name = dto.name.trim();
    if (!name) throw Errors.badRequest('NAME_REQUIRED', 'Enter a group name');
    return this.prisma.$transaction(async (tx) =>
      withIdempotency(tx, actor.userId, operationKey, { op: 'group.create', payload: { name, groupType: dto.groupType } }, async () => {
        const scope = await tx.scope.create({ data: { kind: 'GROUP' } });
        const group = await tx.group.create({
          data: { scopeId: scope.id, name, groupType: dto.groupType, createdById: actor.userId },
        });
        await tx.membership.create({ data: { scopeId: scope.id, userId: actor.userId, role: 'OWNER' } });
        await bumpScope(tx, scope.id, { type: 'GROUP_CREATED' });
        await pushUserChange(tx, actor.userId, { type: 'MEMBERSHIP_ADDED', scopeId: scope.id });
        await audit(tx, actor, { action: 'GROUP_CREATE', targetType: 'group', targetId: group.id });
        return this.detailIn(tx, scope.id, actor.userId);
      }),
    );
  }

  /** M10: the caller's groups with their own confirmed balance. */
  async list(userId: string, status: 'active' | 'archived' = 'active') {
    const memberships = await this.prisma.membership.findMany({
      where: {
        userId,
        status: 'ACTIVE',
        scope: { kind: 'GROUP', status: status === 'archived' ? 'ARCHIVED' : { in: ['ACTIVE', 'FROZEN'] } },
      },
      include: {
        scope: {
          include: { group: true, _count: { select: { memberships: { where: { status: 'ACTIVE' } } } } },
        },
        balances: true,
      },
      orderBy: { joinedAt: 'desc' },
    });
    return memberships.map((m) => ({
      scopeId: m.scopeId,
      name: m.scope.group!.name,
      groupType: m.scope.group!.groupType,
      status: m.scope.status,
      myRole: m.role,
      memberCount: m.scope._count.memberships,
      myNetPaise: (m.balances[0]?.netPaise ?? 0n).toString(),
    }));
  }

  /** M12/M13: group detail, members with confirmed balances, pending transfer. */
  detail(scopeId: string, userId: string) {
    return this.prisma.$transaction((tx) => this.detailIn(tx, scopeId, userId));
  }

  private async detailIn(tx: Tx, scopeId: string, userId: string) {
    const me = await requireMember(tx, scopeId, userId);
    const scope = await tx.scope.findUniqueOrThrow({
      where: { id: scopeId },
      include: {
        group: true,
        memberships: { include: { user: true, balances: true }, orderBy: { joinedAt: 'asc' } },
        ownershipTransfers: { where: { status: 'PENDING' } },
      },
    });
    if (scope.kind !== 'GROUP' || !scope.group) throw Errors.notFound('SCOPE_NOT_FOUND');

    const [spend] = await tx.$queryRaw<{ total: bigint; mine: bigint }[]>`
      SELECT coalesce(sum(v.amount_paise), 0)::bigint AS total,
             coalesce(sum(s.share_paise), 0)::bigint AS mine
      FROM active_expense_versions v
      LEFT JOIN expense_shares s ON s.version_id = v.id AND s.member_id = ${me.id}::uuid
      WHERE v.scope_id = ${scopeId}::uuid`;

    const transfer = scope.ownershipTransfers[0];
    const myNet = scope.memberships.find((m) => m.id === me.id)?.balances[0]?.netPaise ?? 0n;
    return {
      scopeId: scope.id,
      groupId: scope.group.id,
      name: scope.group.name,
      groupType: scope.group.groupType,
      status: scope.status,
      currency: scope.currency,
      simplifyDebts: scope.simplifyDebts,
      revision: scope.revision,
      myMembershipId: me.id,
      myRole: me.role,
      totalSpendPaise: spend.total.toString(),
      mySharePaise: spend.mine.toString(),
      myNetPaise: myNet.toString(),
      members: scope.memberships
        .filter((m) => m.status === 'ACTIVE' || (m.balances[0]?.netPaise ?? 0n) !== 0n)
        .map((m) => ({
          membershipId: m.id,
          userId: m.userId,
          displayName: displayNameOf(m.user),
          role: m.role,
          status: m.status,
          netPaise: (m.balances[0]?.netPaise ?? 0n).toString(),
          isMe: m.userId === userId,
        })),
      pendingTransfer: transfer
        ? { id: transfer.id, fromUserId: transfer.fromUserId, toUserId: transfer.toUserId, createdAt: transfer.createdAt }
        : null,
    };
  }

  /** M15: owner-only settings; audited; simplify toggle blocked during open claims/disputes. */
  update(actor: Actor, scopeId: string, dto: UpdateGroupDto) {
    return this.prisma.$transaction(async (tx) => {
      const scope = await lockScope(tx, scopeId);
      await requireMember(tx, scopeId, actor.userId, ['OWNER']);
      requireActiveScope(scope);
      checkRevision(scope, dto.expectedRevision);

      const group = await tx.group.findUniqueOrThrow({ where: { scopeId } });
      const changes: Record<string, string | boolean> = {};
      const name = dto.name?.trim();
      if (dto.name !== undefined && !name) throw Errors.badRequest('NAME_REQUIRED', 'Enter a group name');
      if (name && name !== group.name) changes.name = name;
      if (dto.groupType && dto.groupType !== group.groupType) changes.groupType = dto.groupType;
      if (dto.simplifyDebts !== undefined && dto.simplifyDebts !== scope.simplify_debts) {
        if (await hasOpenClaimsOrDisputes(tx, scopeId)) {
          throw Errors.rule('SIMPLIFY_BLOCKED', 'Resolve pending claims and disputes before changing this setting');
        }
        changes.simplifyDebts = dto.simplifyDebts;
      }
      if (Object.keys(changes).length === 0) return this.detailIn(tx, scopeId, actor.userId);

      if (changes.name !== undefined || changes.groupType !== undefined) {
        await tx.group.update({
          where: { scopeId },
          data: { name: name ?? undefined, groupType: dto.groupType, updatedAt: new Date() },
        });
      }
      if (changes.simplifyDebts !== undefined) {
        await tx.scope.update({ where: { id: scopeId }, data: { simplifyDebts: dto.simplifyDebts } });
      }
      await bumpScope(tx, scopeId, { type: 'GROUP_UPDATED', fields: Object.keys(changes) });
      await audit(tx, actor, { action: 'GROUP_SETTINGS_UPDATE', targetType: 'scope', targetId: scopeId, metadata: changes });
      return this.detailIn(tx, scopeId, actor.userId);
    });
  }

  /** M13: only the owner changes roles; the owner role moves only by transfer. */
  changeRole(actor: Actor, scopeId: string, membershipId: string, role: 'ADMIN' | 'MEMBER') {
    return this.prisma.$transaction(async (tx) => {
      const scope = await lockScope(tx, scopeId);
      await requireMember(tx, scopeId, actor.userId, ['OWNER']);
      requireActiveScope(scope);
      const target = await this.targetMember(tx, scopeId, membershipId);
      if (target.role === 'OWNER') throw Errors.rule('OWNER_ROLE_FIXED', 'Transfer ownership instead');
      if (target.role !== role) {
        await tx.membership.update({ where: { id: membershipId }, data: { role } });
        await bumpScope(tx, scopeId, { type: 'MEMBER_ROLE_CHANGED', membershipId });
        await audit(tx, actor, {
          action: 'MEMBER_ROLE_CHANGE', targetType: 'membership', targetId: membershipId, metadata: { from: target.role, to: role },
        });
      }
      return this.detailIn(tx, scopeId, actor.userId);
    });
  }

  /** BR-06: owner or admin removes a settled member. Admins may remove members only. */
  removeMember(actor: Actor, scopeId: string, membershipId: string, reason?: string) {
    return this.prisma.$transaction(async (tx) => {
      const scope = await lockScope(tx, scopeId);
      const me = await requireMember(tx, scopeId, actor.userId, ['OWNER', 'ADMIN']);
      requireActiveScope(scope);
      const target = await this.targetMember(tx, scopeId, membershipId);
      if (target.id === me.id) throw Errors.rule('USE_LEAVE', 'Use Leave group to remove yourself');
      if (target.role === 'OWNER') throw Errors.forbidden('CANNOT_REMOVE_OWNER');
      if (me.role === 'ADMIN' && target.role !== 'MEMBER') throw Errors.forbidden('ROLE_REQUIRED');
      await assertMemberSettled(tx, scopeId, target.id, target.userId);

      await tx.membership.update({ where: { id: target.id }, data: { status: 'REMOVED', endedAt: new Date() } });
      const rev = await bumpScope(tx, scopeId, { type: 'MEMBER_REMOVED', membershipId: target.id });
      await pushUserChange(tx, target.userId, { type: 'MEMBERSHIP_REMOVED', scopeId });
      await audit(tx, actor, { action: 'MEMBER_REMOVE', targetType: 'membership', targetId: target.id, reason });
      await outbox(tx, {
        scopeId, eventType: 'MEMBER_REMOVED', dedupeKey: `member-removed:${scopeId}:${rev}`,
        payload: { scopeId, membershipId: target.id, userId: target.userId },
      });
      return this.detailIn(tx, scopeId, actor.userId);
    });
  }

  /** BR-06/BR-37: leave only when settled; the owner must transfer first. */
  leave(actor: Actor, scopeId: string) {
    return this.prisma.$transaction(async (tx) => {
      const scope = await lockScope(tx, scopeId);
      const me = await requireMember(tx, scopeId, actor.userId);
      if (scope.kind !== 'GROUP') throw Errors.notFound('SCOPE_NOT_FOUND');
      if (me.role === 'OWNER') throw Errors.rule('OWNER_MUST_TRANSFER', 'Transfer ownership before leaving');
      await assertMemberSettled(tx, scopeId, me.id, me.userId);

      await tx.membership.update({ where: { id: me.id }, data: { status: 'LEFT', endedAt: new Date() } });
      await bumpScope(tx, scopeId, { type: 'MEMBER_LEFT', membershipId: me.id });
      await pushUserChange(tx, me.userId, { type: 'MEMBERSHIP_REMOVED', scopeId });
      await audit(tx, actor, { action: 'MEMBER_LEAVE', targetType: 'membership', targetId: me.id });
      return { scopeId, left: true };
    });
  }

  /** M15: owner proposes; the recipient must accept. One pending transfer per group. */
  requestTransfer(actor: Actor, scopeId: string, toMembershipId: string) {
    return this.prisma.$transaction(async (tx) => {
      const scope = await lockScope(tx, scopeId);
      const me = await requireMember(tx, scopeId, actor.userId, ['OWNER']);
      requireActiveScope(scope);
      const target = await this.targetMember(tx, scopeId, toMembershipId);
      if (target.id === me.id) throw Errors.rule('TRANSFER_TO_SELF', 'Choose another member');
      try {
        const t = await tx.ownershipTransfer.create({
          data: { scopeId, fromUserId: actor.userId, toUserId: target.userId },
        });
        await bumpScope(tx, scopeId, { type: 'OWNERSHIP_TRANSFER_REQUESTED', transferId: t.id });
        await audit(tx, actor, { action: 'OWNERSHIP_TRANSFER_REQUEST', targetType: 'ownership_transfer', targetId: t.id });
        await outbox(tx, {
          scopeId, eventType: 'OWNERSHIP_TRANSFER_REQUESTED', dedupeKey: `transfer-requested:${t.id}`,
          payload: { scopeId, transferId: t.id, toUserId: target.userId },
        });
        return this.detailIn(tx, scopeId, actor.userId);
      } catch (e) {
        if (isUniqueViolation(e)) throw Errors.conflict('TRANSFER_PENDING', 'An ownership transfer is already pending');
        throw e;
      }
    });
  }

  /** Recipient accepts: old owner becomes admin, recipient becomes owner. */
  acceptTransfer(actor: Actor, transferId: string) {
    return this.prisma.$transaction(async (tx) => {
      const t = await tx.ownershipTransfer.findUnique({ where: { id: transferId } });
      if (!t || t.toUserId !== actor.userId) throw Errors.notFound('TRANSFER_NOT_FOUND');
      const scope = await lockScope(tx, t.scopeId);
      requireActiveScope(scope);
      const fresh = await tx.ownershipTransfer.findUniqueOrThrow({ where: { id: transferId } });
      if (fresh.status !== 'PENDING') throw Errors.rule('TRANSFER_NOT_PENDING', 'This transfer is no longer pending');
      const from = await tx.membership.findUnique({ where: { scopeId_userId: { scopeId: t.scopeId, userId: t.fromUserId } } });
      const to = await requireMember(tx, t.scopeId, actor.userId);
      if (!from || from.status !== 'ACTIVE' || from.role !== 'OWNER') {
        throw Errors.rule('TRANSFER_STALE', 'The requester is no longer the owner');
      }
      // Demote first: the partial unique index allows only one active owner.
      await tx.membership.update({ where: { id: from.id }, data: { role: 'ADMIN' } });
      await tx.membership.update({ where: { id: to.id }, data: { role: 'OWNER' } });
      await tx.ownershipTransfer.update({ where: { id: t.id }, data: { status: 'ACCEPTED', resolvedAt: new Date() } });
      await bumpScope(tx, t.scopeId, { type: 'OWNERSHIP_TRANSFERRED', transferId: t.id });
      await audit(tx, actor, { action: 'OWNERSHIP_TRANSFER_ACCEPT', targetType: 'ownership_transfer', targetId: t.id });
      return this.detailIn(tx, t.scopeId, actor.userId);
    });
  }

  /** Owner withdraws or recipient declines. */
  cancelTransfer(actor: Actor, transferId: string) {
    return this.prisma.$transaction(async (tx) => {
      const t = await tx.ownershipTransfer.findUnique({ where: { id: transferId } });
      if (!t || (t.toUserId !== actor.userId && t.fromUserId !== actor.userId)) throw Errors.notFound('TRANSFER_NOT_FOUND');
      await lockScope(tx, t.scopeId);
      const fresh = await tx.ownershipTransfer.findUniqueOrThrow({ where: { id: transferId } });
      if (fresh.status !== 'PENDING') throw Errors.rule('TRANSFER_NOT_PENDING', 'This transfer is no longer pending');
      await tx.ownershipTransfer.update({ where: { id: t.id }, data: { status: 'CANCELLED', resolvedAt: new Date() } });
      await bumpScope(tx, t.scopeId, { type: 'OWNERSHIP_TRANSFER_CANCELLED', transferId: t.id });
      await audit(tx, actor, { action: 'OWNERSHIP_TRANSFER_CANCEL', targetType: 'ownership_transfer', targetId: t.id });
      return this.detailIn(tx, t.scopeId, actor.userId);
    });
  }

  /** BR-06: archive only a fully settled group; archived groups are read-only. */
  setArchived(actor: Actor, scopeId: string, archived: boolean) {
    return this.prisma.$transaction(async (tx) => {
      const scope = await lockScope(tx, scopeId);
      await requireMember(tx, scopeId, actor.userId, ['OWNER']);
      if (scope.kind !== 'GROUP') throw Errors.notFound('SCOPE_NOT_FOUND');
      if (archived) {
        if (scope.status !== 'ACTIVE') throw Errors.rule('SCOPE_NOT_ACTIVE', 'Only an active group can be archived');
        await assertScopeSettled(tx, scopeId);
      } else if (scope.status !== 'ARCHIVED') {
        throw Errors.rule('SCOPE_NOT_ARCHIVED', 'This group is not archived');
      }
      await tx.scope.update({ where: { id: scopeId }, data: { status: archived ? 'ARCHIVED' : 'ACTIVE' } });
      if (archived) {
        await tx.ownershipTransfer.updateMany({
          where: { scopeId, status: 'PENDING' }, data: { status: 'CANCELLED', resolvedAt: new Date() },
        });
      }
      await bumpScope(tx, scopeId, { type: archived ? 'GROUP_ARCHIVED' : 'GROUP_RESTORED' });
      await audit(tx, actor, { action: archived ? 'GROUP_ARCHIVE' : 'GROUP_RESTORE', targetType: 'scope', targetId: scopeId });
      return this.detailIn(tx, scopeId, actor.userId);
    });
  }

  private async targetMember(tx: Tx, scopeId: string, membershipId: string) {
    const m = await tx.membership.findUnique({ where: { id: membershipId } });
    if (!m || m.scopeId !== scopeId || m.status !== 'ACTIVE') throw Errors.notFound('MEMBER_NOT_FOUND');
    return m;
  }
}
