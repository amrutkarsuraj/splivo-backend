import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { audit, outbox } from '../../common/audit/audit.js';
import { Errors, isUniqueViolation } from '../../common/http/errors.js';
import type { Actor } from '../../common/http/request-context.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import {
  bumpScope,
  lockScope,
  pushUserChange,
  requireActiveScope,
  requireMember,
  type Tx,
} from '../../common/scope/scope.helpers.js';
import { displayNameOf } from '../groups/groups.service.js';
import { extractToken, hashInviteToken, newInviteToken } from './invite-token.js';

const DAY_MS = 86_400_000;
const MAX_ACTIVE_FRIEND_INVITES = 20;
const MAX_ACTIVE_GROUP_INVITES = 20;

type InviteRow = NonNullable<Awaited<ReturnType<PrismaService['invite']['findUnique']>>>;

@Injectable()
export class InvitesService {
  private readonly baseUrl: string;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService,
  ) {
    this.baseUrl = (config.get<string>('INVITE_BASE_URL') ?? 'https://splivo.app/i').replace(/\/$/, '');
  }

  /** M14: owner or delegated admin creates an expiring, revocable group link. */
  createGroupInvite(actor: Actor, scopeId: string, expiresInDays = 7) {
    return this.prisma.$transaction(async (tx) => {
      const scope = await lockScope(tx, scopeId);
      await requireMember(tx, scopeId, actor.userId, ['OWNER', 'ADMIN']);
      if (scope.kind !== 'GROUP') throw Errors.notFound('SCOPE_NOT_FOUND');
      requireActiveScope(scope);
      const active = await tx.invite.count({ where: { scopeId, revokedAt: null, expiresAt: { gt: new Date() } } });
      if (active >= MAX_ACTIVE_GROUP_INVITES) throw Errors.tooMany('INVITE_LIMIT', 'Revoke an old link first');
      return this.issue(tx, actor, 'GROUP', scopeId, expiresInDays);
    });
  }

  /** M08: personal friend link (single use by one other person). */
  createFriendInvite(actor: Actor, expiresInDays = 7) {
    return this.prisma.$transaction(async (tx) => {
      const active = await tx.invite.count({
        where: { kind: 'FRIEND', createdById: actor.userId, revokedAt: null, expiresAt: { gt: new Date() } },
      });
      if (active >= MAX_ACTIVE_FRIEND_INVITES) throw Errors.tooMany('INVITE_LIMIT', 'Revoke an old link first');
      return this.issue(tx, actor, 'FRIEND', null, expiresInDays);
    });
  }

  private async issue(tx: Tx, actor: Actor, kind: 'GROUP' | 'FRIEND', scopeId: string | null, days: number) {
    const { token, tokenHash } = newInviteToken();
    const invite = await tx.invite.create({
      data: { kind, scopeId, createdById: actor.userId, tokenHash, expiresAt: new Date(Date.now() + days * DAY_MS) },
    });
    await audit(tx, actor, { action: 'INVITE_CREATE', targetType: 'invite', targetId: invite.id, metadata: { kind } });
    // The raw token is returned exactly once and never stored or logged.
    return { id: invite.id, kind, token, url: `${this.baseUrl}/${token}`, expiresAt: invite.expiresAt };
  }

  /** M14: active links for a group (no tokens). */
  async listGroupInvites(userId: string, scopeId: string) {
    await requireMember(this.prisma, scopeId, userId, ['OWNER', 'ADMIN']);
    const invites = await this.prisma.invite.findMany({
      where: { scopeId, revokedAt: null, expiresAt: { gt: new Date() } },
      include: { createdBy: true, _count: { select: { acceptances: true } } },
      orderBy: { createdAt: 'desc' },
    });
    return invites.map((i) => ({
      id: i.id,
      createdBy: displayNameOf(i.createdBy),
      expiresAt: i.expiresAt,
      createdAt: i.createdAt,
      acceptedCount: i._count.acceptances,
    }));
  }

  /** M07: my active friend links. */
  async listFriendInvites(userId: string) {
    const invites = await this.prisma.invite.findMany({
      where: { kind: 'FRIEND', createdById: userId, revokedAt: null, expiresAt: { gt: new Date() } },
      include: { _count: { select: { acceptances: true } } },
      orderBy: { createdAt: 'desc' },
    });
    return invites
      .filter((i) => i._count.acceptances === 0)
      .map((i) => ({ id: i.id, expiresAt: i.expiresAt, createdAt: i.createdAt }));
  }

  revoke(actor: Actor, inviteId: string) {
    return this.prisma.$transaction(async (tx) => {
      const invite = await tx.invite.findUnique({ where: { id: inviteId } });
      if (!invite) throw Errors.notFound('INVITE_NOT_FOUND');
      if (invite.kind === 'GROUP') {
        await lockScope(tx, invite.scopeId!);
        await requireMember(tx, invite.scopeId!, actor.userId, ['OWNER', 'ADMIN']);
      } else if (invite.createdById !== actor.userId) {
        throw Errors.notFound('INVITE_NOT_FOUND');
      }
      if (!invite.revokedAt) {
        await tx.invite.update({ where: { id: inviteId }, data: { revokedAt: new Date() } });
        await audit(tx, actor, { action: 'INVITE_REVOKE', targetType: 'invite', targetId: inviteId });
      }
      return { id: inviteId, revoked: true };
    });
  }

  /** M04: authenticated preview. Never exposes balances or expenses. */
  async preview(userId: string, rawToken: string) {
    const invite = await this.usableInvite(this.prisma, rawToken);
    const inviter = await this.prisma.user.findUniqueOrThrow({ where: { id: invite.createdById } });
    if (invite.kind === 'GROUP') {
      const scope = await this.prisma.scope.findUniqueOrThrow({
        where: { id: invite.scopeId! },
        include: { group: true, _count: { select: { memberships: { where: { status: 'ACTIVE' } } } } },
      });
      const mine = await this.prisma.membership.findUnique({
        where: { scopeId_userId: { scopeId: scope.id, userId } },
      });
      return {
        kind: 'GROUP' as const,
        invitedBy: displayNameOf(inviter),
        groupName: scope.group!.name,
        groupType: scope.group!.groupType,
        memberCount: scope._count.memberships,
        alreadyMember: mine?.status === 'ACTIVE',
        joinable: scope.status === 'ACTIVE',
        scopeId: mine?.status === 'ACTIVE' ? scope.id : null,
        expiresAt: invite.expiresAt,
      };
    }
    const isSelf = invite.createdById === userId;
    const [low, high] = [invite.createdById, userId].sort();
    const friendship = isSelf ? null : await this.prisma.friendship.findUnique({
      where: { userLowId_userHighId: { userLowId: low, userHighId: high } },
    });
    return {
      kind: 'FRIEND' as const,
      invitedBy: displayNameOf(inviter),
      isSelf,
      alreadyFriends: friendship?.status === 'ACTIVE',
      joinable: !isSelf && friendship?.status !== 'BLOCKED',
      expiresAt: invite.expiresAt,
    };
  }

  /** M04 / BR-04: idempotent accept (T22: accepting twice yields one membership). */
  async accept(actor: Actor, rawToken: string) {
    try {
      return await this.acceptOnce(actor, rawToken);
    } catch (e) {
      // Two people accepting each other's friend links at once can race on the
      // friendship pair; the retry finds the row the other transaction created.
      if (isUniqueViolation(e)) return this.acceptOnce(actor, rawToken);
      throw e;
    }
  }

  private acceptOnce(actor: Actor, rawToken: string) {
    return this.prisma.$transaction(async (tx) => {
      const invite = await this.usableInvite(tx, rawToken);
      return invite.kind === 'GROUP' ? this.acceptGroup(tx, actor, invite) : this.acceptFriend(tx, actor, invite);
    });
  }

  private async acceptGroup(tx: Tx, actor: Actor, invite: InviteRow) {
    const scopeId = invite.scopeId!;
    const scope = await lockScope(tx, scopeId);
    if (scope.status !== 'ACTIVE') throw Errors.rule('SCOPE_ARCHIVED', 'This group is not accepting new members');

    const existing = await tx.membership.findUnique({ where: { scopeId_userId: { scopeId, userId: actor.userId } } });
    if (existing?.status === 'ACTIVE') {
      return { kind: 'GROUP' as const, scopeId, membershipId: existing.id, alreadyMember: true };
    }
    const membership = existing
      ? await tx.membership.update({
          where: { id: existing.id },
          data: { status: 'ACTIVE', role: 'MEMBER', endedAt: null },
        })
      : await tx.membership.create({ data: { scopeId, userId: actor.userId, role: 'MEMBER' } });

    await tx.inviteAcceptance.upsert({
      where: { inviteId_userId: { inviteId: invite.id, userId: actor.userId } },
      create: { inviteId: invite.id, userId: actor.userId },
      update: {},
    });
    const rev = await bumpScope(tx, scopeId, { type: 'MEMBER_JOINED', membershipId: membership.id });
    await pushUserChange(tx, actor.userId, { type: 'MEMBERSHIP_ADDED', scopeId });
    await audit(tx, actor, { action: 'INVITE_ACCEPT', targetType: 'invite', targetId: invite.id });
    await outbox(tx, {
      scopeId, eventType: 'MEMBER_JOINED', dedupeKey: `member-joined:${scopeId}:${rev}`,
      payload: { scopeId, membershipId: membership.id, userId: actor.userId },
    });
    return { kind: 'GROUP' as const, scopeId, membershipId: membership.id, alreadyMember: false };
  }

  private async acceptFriend(tx: Tx, actor: Actor, invite: InviteRow) {
    const inviterId = invite.createdById;
    if (inviterId === actor.userId) throw Errors.rule('SELF_INVITE', 'You cannot accept your own invite');

    const usedBy = await tx.inviteAcceptance.findFirst({ where: { inviteId: invite.id } });
    if (usedBy && usedBy.userId !== actor.userId) throw Errors.gone('INVITE_USED', 'This invite has already been used');

    const [low, high] = [inviterId, actor.userId].sort();
    let friendship = await tx.friendship.findUnique({ where: { userLowId_userHighId: { userLowId: low, userHighId: high } } });
    if (friendship?.status === 'BLOCKED') throw Errors.rule('FRIENDSHIP_BLOCKED', 'This invite cannot be accepted');
    const alreadyFriends = friendship?.status === 'ACTIVE';

    if (!friendship) {
      friendship = await tx.friendship.create({ data: { userLowId: low, userHighId: high } });
    } else if (friendship.status === 'INACTIVE') {
      friendship = await tx.friendship.update({
        where: { id: friendship.id }, data: { status: 'ACTIVE', updatedAt: new Date() },
      });
    }

    // Direct scope with both memberships; reactivated if it already existed.
    let scope = await tx.scope.findUnique({ where: { friendshipId: friendship.id } });
    if (!scope) scope = await tx.scope.create({ data: { kind: 'DIRECT', friendshipId: friendship.id } });
    await lockScope(tx, scope.id);
    for (const userId of [low, high]) {
      await tx.membership.upsert({
        where: { scopeId_userId: { scopeId: scope.id, userId } },
        create: { scopeId: scope.id, userId, role: 'MEMBER' },
        update: { status: 'ACTIVE', endedAt: null },
      });
    }

    await tx.inviteAcceptance.upsert({
      where: { inviteId_userId: { inviteId: invite.id, userId: actor.userId } },
      create: { inviteId: invite.id, userId: actor.userId },
      update: {},
    });
    if (!alreadyFriends) {
      const rev = await bumpScope(tx, scope.id, { type: 'FRIENDSHIP_ACTIVE', friendshipId: friendship.id });
      for (const userId of [low, high]) {
        await pushUserChange(tx, userId, { type: 'FRIEND_ADDED', friendshipId: friendship.id, scopeId: scope.id });
      }
      await audit(tx, actor, { action: 'INVITE_ACCEPT', targetType: 'invite', targetId: invite.id });
      await outbox(tx, {
        scopeId: scope.id, eventType: 'FRIEND_ADDED', dedupeKey: `friend-added:${scope.id}:${rev}`,
        payload: { friendshipId: friendship.id, inviterId, acceptedBy: actor.userId },
      });
    }
    return { kind: 'FRIEND' as const, friendshipId: friendship.id, scopeId: scope.id, alreadyFriends };
  }

  private async usableInvite(tx: Tx | PrismaService, rawToken: string): Promise<InviteRow> {
    const invite = await tx.invite.findUnique({ where: { tokenHash: hashInviteToken(extractToken(rawToken)) } });
    if (!invite) throw Errors.notFound('INVITE_NOT_FOUND', 'This invite link is not valid');
    if (invite.revokedAt) throw Errors.gone('INVITE_REVOKED', 'This invite was revoked. Ask for a new link.');
    if (invite.expiresAt <= new Date()) throw Errors.gone('INVITE_EXPIRED', 'This invite has expired. Ask for a new link.');
    return invite;
  }
}
