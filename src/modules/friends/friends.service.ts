import { Injectable } from '@nestjs/common';
import { audit } from '../../common/audit/audit.js';
import { Errors } from '../../common/http/errors.js';
import type { Actor } from '../../common/http/request-context.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { bumpScope, lockScope, pushUserChange } from '../../common/scope/scope.helpers.js';
import { displayNameOf } from '../groups/groups.service.js';

@Injectable()
export class FriendsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * M07: own relationships only (no public directory). The balance shown is
   * the direct-scope balance; group balances stay in their groups (BR-21).
   */
  async list(userId: string) {
    const rows = await this.prisma.friendship.findMany({
      where: { OR: [{ userLowId: userId }, { userHighId: userId }], status: { in: ['ACTIVE', 'BLOCKED'] } },
      include: {
        userLow: true,
        userHigh: true,
        scope: { include: { memberships: { where: { userId }, include: { balances: true } } } },
      },
    });
    return rows
      .map((f) => {
        const other = f.userLowId === userId ? f.userHigh : f.userLow;
        const mine = f.scope?.memberships[0];
        return {
          friendshipId: f.id,
          userId: other.id,
          displayName: displayNameOf(other),
          status: f.status,
          blockedByMe: f.blockedById === userId,
          directScopeId: f.scope?.id ?? null,
          directNetPaise: (mine?.balances[0]?.netPaise ?? 0n).toString(),
        };
      })
      .sort((a, b) => a.displayName.localeCompare(b.displayName));
  }

  /** M09: direct balance plus each shared group, never netted together. */
  async detail(userId: string, friendshipId: string) {
    const f = await this.prisma.friendship.findUnique({
      where: { id: friendshipId },
      include: { userLow: true, userHigh: true, scope: true },
    });
    if (!f || (f.userLowId !== userId && f.userHighId !== userId)) throw Errors.notFound('FRIEND_NOT_FOUND');
    const other = f.userLowId === userId ? f.userHigh : f.userLow;

    const myMemberships = await this.prisma.membership.findMany({
      where: { userId, status: 'ACTIVE' },
      include: { balances: true, scope: { include: { group: true } } },
    });
    const theirScopes = new Set(
      (
        await this.prisma.membership.findMany({
          where: { userId: other.id, status: 'ACTIVE', scopeId: { in: myMemberships.map((m) => m.scopeId) } },
          select: { scopeId: true },
        })
      ).map((m) => m.scopeId),
    );
    const direct = myMemberships.find((m) => m.scopeId === f.scope?.id);

    return {
      friendshipId: f.id,
      status: f.status,
      blockedByMe: f.blockedById === userId,
      friend: {
        userId: other.id,
        displayName: displayNameOf(other),
        // BR-02: shared only as needed to pay them; hidden while blocked.
        upiId: f.status === 'ACTIVE' ? other.upiId : null,
      },
      direct: f.scope
        ? { scopeId: f.scope.id, myNetPaise: (direct?.balances[0]?.netPaise ?? 0n).toString() }
        : null,
      sharedGroups: myMemberships
        .filter((m) => m.scope.kind === 'GROUP' && m.scope.status !== 'ARCHIVED' && theirScopes.has(m.scopeId))
        .map((m) => ({
          scopeId: m.scopeId,
          name: m.scope.group!.name,
          groupType: m.scope.group!.groupType,
          myNetPaise: (m.balances[0]?.netPaise ?? 0n).toString(),
        })),
    };
  }

  /** BR-03: blocking limits contact and new direct activity; obligations stay. */
  setBlocked(actor: Actor, friendshipId: string, blocked: boolean) {
    return this.prisma.$transaction(async (tx) => {
      const f = await tx.friendship.findUnique({ where: { id: friendshipId }, include: { scope: true } });
      if (!f || (f.userLowId !== actor.userId && f.userHighId !== actor.userId)) throw Errors.notFound('FRIEND_NOT_FOUND');
      if (f.scope) await lockScope(tx, f.scope.id);
      if (blocked) {
        if (f.status === 'BLOCKED') return { friendshipId, status: f.status };
        await tx.friendship.update({
          where: { id: f.id }, data: { status: 'BLOCKED', blockedById: actor.userId, updatedAt: new Date() },
        });
      } else {
        if (f.status !== 'BLOCKED') return { friendshipId, status: f.status };
        if (f.blockedById !== actor.userId) throw Errors.forbidden('NOT_BLOCKER', 'Only the person who blocked can unblock');
        await tx.friendship.update({
          where: { id: f.id }, data: { status: 'ACTIVE', blockedById: null, updatedAt: new Date() },
        });
      }
      if (f.scope) await bumpScope(tx, f.scope.id, { type: blocked ? 'FRIEND_BLOCKED' : 'FRIEND_UNBLOCKED' });
      for (const uid of [f.userLowId, f.userHighId]) {
        await pushUserChange(tx, uid, { type: 'FRIENDSHIP_CHANGED', friendshipId: f.id });
      }
      await audit(tx, actor, { action: blocked ? 'FRIEND_BLOCK' : 'FRIEND_UNBLOCK', targetType: 'friendship', targetId: f.id });
      return { friendshipId, status: blocked ? 'BLOCKED' : 'ACTIVE' };
    });
  }
}
