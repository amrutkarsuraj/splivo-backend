import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { IsOptional, IsUUID, Matches } from 'class-validator';
import { UserId } from '../../common/auth/decorators.js';
import { CurrentActor, IdempotencyKey, type Actor } from '../../common/http/request-context.js';
import { ExportsService } from './exports.service.js';
import { ReportsService } from './reports.service.js';

const uuid = new ParseUUIDPipe();
const DATE = /^\d{4}-\d{2}-\d{2}$/;

class RangeQuery {
  @Matches(DATE)
  from: string;

  @Matches(DATE)
  to: string;
}

class RequestExportDto {
  /** Omit for your own private records. */
  @IsOptional()
  @IsUUID()
  scopeId?: string;

  @Matches(DATE)
  from: string;

  @Matches(DATE)
  to: string;
}

/** M38 – M40. */
@Controller()
export class ReportsController {
  constructor(
    private readonly reports: ReportsService,
    private readonly exports: ExportsService,
  ) {}

  @Get('reports/scopes/:scopeId')
  scope(@UserId() userId: string, @Param('scopeId', uuid) scopeId: string, @Query() q: RangeQuery) {
    return this.reports.scopeReport(userId, scopeId, q.from, q.to);
  }

  @Get('exports/columns')
  columns() {
    return this.exports.columns();
  }

  @Get('exports')
  list(@UserId() userId: string) {
    return this.exports.list(userId);
  }

  @Post('exports')
  request(@CurrentActor() actor: Actor, @Body() dto: RequestExportDto, @IdempotencyKey() key?: string) {
    return this.exports.request(actor, dto, key);
  }

  @Get('exports/:id')
  get(@UserId() userId: string, @Param('id', uuid) id: string) {
    return this.exports.get(userId, id);
  }

  @Get('exports/:id/url')
  url(@UserId() userId: string, @Param('id', uuid) id: string) {
    return this.exports.downloadUrl(userId, id);
  }
}
