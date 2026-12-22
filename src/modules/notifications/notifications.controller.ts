import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { Auth, UserId } from '../../common/auth/decorators.js';
import type { AuthContext } from '../../common/auth/auth.types.js';
import { ListNotificationsQuery, RegisterDeviceDto, UpdatePreferencesDto } from './notifications.dto.js';
import { NotificationsService } from './notifications.service.js';

const uuid = new ParseUUIDPipe();

@Controller()
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  @Post('devices')
  @HttpCode(200)
  register(@Auth() auth: AuthContext, @Body() dto: RegisterDeviceDto) {
    return this.notifications.registerDevice(auth.userId!, auth.deviceId, dto.token, dto.platform);
  }

  @Delete('devices/current')
  unregister(@Auth() auth: AuthContext) {
    return this.notifications.unregisterDevice(auth.userId!, auth.deviceId);
  }

  @Get('notifications')
  list(@UserId() userId: string, @Query() q: ListNotificationsQuery) {
    return this.notifications.list(userId, q.cursor, q.limit);
  }

  @Get('notifications/unread-count')
  unread(@UserId() userId: string) {
    return this.notifications.unreadCount(userId);
  }

  @Post('notifications/read-all')
  @HttpCode(200)
  readAll(@UserId() userId: string) {
    return this.notifications.markAllRead(userId);
  }

  @Post('notifications/:id/read')
  @HttpCode(200)
  read(@UserId() userId: string, @Param('id', uuid) id: string) {
    return this.notifications.markRead(userId, id);
  }

  @Get('me/preferences')
  preferences(@UserId() userId: string) {
    return this.notifications.preferences(userId);
  }

  @Patch('me/preferences')
  updatePreferences(@UserId() userId: string, @Body() dto: UpdatePreferencesDto) {
    return this.notifications.updatePreferences(userId, dto);
  }
}
