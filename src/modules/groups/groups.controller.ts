import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { UserId } from '../../common/auth/decorators.js';
import { CurrentActor, IdempotencyKey, type Actor } from '../../common/http/request-context.js';
import {
  ChangeRoleDto,
  CreateGroupDto,
  ListGroupsQuery,
  RemoveMemberDto,
  TransferOwnershipDto,
  UpdateGroupDto,
} from './groups.dto.js';
import { GroupsService } from './groups.service.js';

const uuid = new ParseUUIDPipe({ version: undefined });

@Controller()
export class GroupsController {
  constructor(private readonly groups: GroupsService) {}

  @Post('groups')
  create(@CurrentActor() actor: Actor, @Body() dto: CreateGroupDto, @IdempotencyKey() key?: string) {
    return this.groups.create(actor, dto, key);
  }

  @Get('groups')
  list(@UserId() userId: string, @Query() q: ListGroupsQuery) {
    return this.groups.list(userId, q.status);
  }

  @Get('groups/:scopeId')
  detail(@UserId() userId: string, @Param('scopeId', uuid) scopeId: string) {
    return this.groups.detail(scopeId, userId);
  }

  @Patch('groups/:scopeId')
  update(@CurrentActor() actor: Actor, @Param('scopeId', uuid) scopeId: string, @Body() dto: UpdateGroupDto) {
    return this.groups.update(actor, scopeId, dto);
  }

  @Post('groups/:scopeId/members/:membershipId/role')
  @HttpCode(200)
  changeRole(
    @CurrentActor() actor: Actor,
    @Param('scopeId', uuid) scopeId: string,
    @Param('membershipId', uuid) membershipId: string,
    @Body() dto: ChangeRoleDto,
  ) {
    return this.groups.changeRole(actor, scopeId, membershipId, dto.role);
  }

  @Delete('groups/:scopeId/members/:membershipId')
  remove(
    @CurrentActor() actor: Actor,
    @Param('scopeId', uuid) scopeId: string,
    @Param('membershipId', uuid) membershipId: string,
    @Body() dto: RemoveMemberDto,
  ) {
    return this.groups.removeMember(actor, scopeId, membershipId, dto?.reason);
  }

  @Post('groups/:scopeId/leave')
  @HttpCode(200)
  leave(@CurrentActor() actor: Actor, @Param('scopeId', uuid) scopeId: string) {
    return this.groups.leave(actor, scopeId);
  }

  @Post('groups/:scopeId/ownership-transfers')
  requestTransfer(@CurrentActor() actor: Actor, @Param('scopeId', uuid) scopeId: string, @Body() dto: TransferOwnershipDto) {
    return this.groups.requestTransfer(actor, scopeId, dto.toMembershipId);
  }

  @Post('ownership-transfers/:id/accept')
  @HttpCode(200)
  acceptTransfer(@CurrentActor() actor: Actor, @Param('id', uuid) id: string) {
    return this.groups.acceptTransfer(actor, id);
  }

  @Post('ownership-transfers/:id/cancel')
  @HttpCode(200)
  cancelTransfer(@CurrentActor() actor: Actor, @Param('id', uuid) id: string) {
    return this.groups.cancelTransfer(actor, id);
  }

  @Post('groups/:scopeId/archive')
  @HttpCode(200)
  archive(@CurrentActor() actor: Actor, @Param('scopeId', uuid) scopeId: string) {
    return this.groups.setArchived(actor, scopeId, true);
  }

  @Post('groups/:scopeId/restore')
  @HttpCode(200)
  restore(@CurrentActor() actor: Actor, @Param('scopeId', uuid) scopeId: string) {
    return this.groups.setArchived(actor, scopeId, false);
  }
}
