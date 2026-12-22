import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { UserId } from '../../common/auth/decorators.js';
import { CurrentActor, type Actor } from '../../common/http/request-context.js';
import { CreateInviteDto, InviteTokenDto } from './invites.dto.js';
import { InvitesService } from './invites.service.js';

const uuid = new ParseUUIDPipe();

@Controller()
export class InvitesController {
  constructor(private readonly invites: InvitesService) {}

  @Post('groups/:scopeId/invites')
  createGroup(@CurrentActor() actor: Actor, @Param('scopeId', uuid) scopeId: string, @Body() dto: CreateInviteDto) {
    return this.invites.createGroupInvite(actor, scopeId, dto.expiresInDays);
  }

  @Get('groups/:scopeId/invites')
  listGroup(@UserId() userId: string, @Param('scopeId', uuid) scopeId: string) {
    return this.invites.listGroupInvites(userId, scopeId);
  }

  @Post('friends/invites')
  createFriend(@CurrentActor() actor: Actor, @Body() dto: CreateInviteDto) {
    return this.invites.createFriendInvite(actor, dto.expiresInDays);
  }

  @Get('friends/invites')
  listFriend(@UserId() userId: string) {
    return this.invites.listFriendInvites(userId);
  }

  @Post('invites/:id/revoke')
  @HttpCode(200)
  revoke(@CurrentActor() actor: Actor, @Param('id', uuid) id: string) {
    return this.invites.revoke(actor, id);
  }

  /** POST so the token never lands in access logs as a query string. */
  @Post('invites/preview')
  @HttpCode(200)
  preview(@UserId() userId: string, @Body() dto: InviteTokenDto) {
    return this.invites.preview(userId, dto.token);
  }

  @Post('invites/accept')
  @HttpCode(200)
  accept(@CurrentActor() actor: Actor, @Body() dto: InviteTokenDto) {
    return this.invites.accept(actor, dto.token);
  }
}
