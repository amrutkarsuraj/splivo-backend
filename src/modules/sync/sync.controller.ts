import { Controller, Get, Query } from '@nestjs/common';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import { UserId } from '../../common/auth/decorators.js';
import { SyncService } from './sync.service.js';

class SyncQuery {
  @IsOptional()
  @IsString()
  @MaxLength(65536)
  cursor?: string;
}

@Controller('sync')
export class SyncController {
  constructor(private readonly sync: SyncService) {}

  @Get()
  pull(@UserId() userId: string, @Query() q: SyncQuery) {
    return this.sync.pull(userId, q.cursor);
  }
}
