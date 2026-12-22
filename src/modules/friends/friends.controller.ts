import { Controller, Get, HttpCode, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { UserId } from '../../common/auth/decorators.js';
import { CurrentActor, type Actor } from '../../common/http/request-context.js';
import { FriendsService } from './friends.service.js';

const uuid = new ParseUUIDPipe();

@Controller('friends')
export class FriendsController {
  constructor(private readonly friends: FriendsService) {}

  @Get()
  list(@UserId() userId: string) {
    return this.friends.list(userId);
  }

  @Get(':friendshipId')
  detail(@UserId() userId: string, @Param('friendshipId', uuid) id: string) {
    return this.friends.detail(userId, id);
  }

  @Post(':friendshipId/block')
  @HttpCode(200)
  block(@CurrentActor() actor: Actor, @Param('friendshipId', uuid) id: string) {
    return this.friends.setBlocked(actor, id, true);
  }

  @Post(':friendshipId/unblock')
  @HttpCode(200)
  unblock(@CurrentActor() actor: Actor, @Param('friendshipId', uuid) id: string) {
    return this.friends.setBlocked(actor, id, false);
  }
}
