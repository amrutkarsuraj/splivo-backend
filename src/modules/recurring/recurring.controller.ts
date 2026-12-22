import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { UserId } from '../../common/auth/decorators.js';
import { CurrentActor, IdempotencyKey, type Actor } from '../../common/http/request-context.js';
import { CreateScheduleDto, ListSchedulesQuery, PostOccurrenceDto, UpdateScheduleDto } from './recurring.dto.js';
import { RecurringService } from './recurring.service.js';

const uuid = new ParseUUIDPipe();

/** M33 – M35: schedules and their review-first drafts. */
@Controller()
export class RecurringController {
  constructor(private readonly recurring: RecurringService) {}

  @Get('schedules')
  list(@UserId() userId: string, @Query() q: ListSchedulesQuery) {
    return this.recurring.list(userId, q);
  }

  @Post('schedules')
  create(@CurrentActor() actor: Actor, @Body() dto: CreateScheduleDto, @IdempotencyKey() key?: string) {
    return this.recurring.create(actor, dto, key);
  }

  @Get('schedules/:id')
  detail(@UserId() userId: string, @Param('id', uuid) id: string) {
    return this.recurring.detail(userId, id);
  }

  @Patch('schedules/:id')
  update(@CurrentActor() actor: Actor, @Param('id', uuid) id: string, @Body() dto: UpdateScheduleDto) {
    return this.recurring.update(actor, id, dto);
  }

  @Post('schedules/:id/pause')
  @HttpCode(200)
  pause(@CurrentActor() actor: Actor, @Param('id', uuid) id: string) {
    return this.recurring.pause(actor, id);
  }

  @Post('schedules/:id/resume')
  @HttpCode(200)
  resume(@CurrentActor() actor: Actor, @Param('id', uuid) id: string) {
    return this.recurring.resume(actor, id);
  }

  @Post('schedules/:id/end')
  @HttpCode(200)
  end(@CurrentActor() actor: Actor, @Param('id', uuid) id: string) {
    return this.recurring.end(actor, id);
  }

  @Post('occurrences/:id/skip')
  @HttpCode(200)
  skip(@CurrentActor() actor: Actor, @Param('id', uuid) id: string) {
    return this.recurring.skip(actor, id);
  }

  @Post('occurrences/:id/post')
  @HttpCode(200)
  post(@CurrentActor() actor: Actor, @Param('id', uuid) id: string, @Body() dto: PostOccurrenceDto, @IdempotencyKey() key?: string) {
    return this.recurring.post(actor, id, dto, key);
  }
}
