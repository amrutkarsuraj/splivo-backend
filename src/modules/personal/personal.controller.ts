import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { UserId } from '../../common/auth/decorators.js';
import { CurrentActor, IdempotencyKey, type Actor } from '../../common/http/request-context.js';
import { ListPersonalQuery, PersonalEntryInputDto, PersonalSummaryQuery, UpdatePersonalEntryDto } from './personal.dto.js';
import { PersonalService } from './personal.service.js';

const uuid = new ParseUUIDPipe();

/** M30–M32: the caller's own private records only. */
@Controller('personal')
export class PersonalController {
  constructor(private readonly personal: PersonalService) {}

  @Get('summary')
  summary(@UserId() userId: string, @Query() q: PersonalSummaryQuery) {
    return this.personal.summary(userId, q);
  }

  @Get('entries')
  list(@UserId() userId: string, @Query() q: ListPersonalQuery) {
    return this.personal.list(userId, q);
  }

  @Post('entries')
  create(@CurrentActor() actor: Actor, @Body() dto: PersonalEntryInputDto, @IdempotencyKey() key?: string) {
    return this.personal.create(actor, dto, key);
  }

  @Get('entries/:id')
  detail(@UserId() userId: string, @Param('id', uuid) id: string) {
    return this.personal.detail(userId, id);
  }

  @Patch('entries/:id')
  update(@CurrentActor() actor: Actor, @Param('id', uuid) id: string, @Body() dto: UpdatePersonalEntryDto) {
    return this.personal.update(actor, id, dto);
  }

  @Delete('entries/:id')
  remove(@CurrentActor() actor: Actor, @Param('id', uuid) id: string) {
    return this.personal.remove(actor, id);
  }
}
