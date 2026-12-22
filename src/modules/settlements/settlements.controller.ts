import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { UserId } from '../../common/auth/decorators.js';
import { CurrentActor, IdempotencyKey, type Actor } from '../../common/http/request-context.js';
import {
  ClaimActionDto,
  CreateClaimDto,
  RecordReceivedDto,
  ListClaimsQuery,
  RejectClaimDto,
  ReversalRequestDto,
  ReminderDto,
  SubmitClaimDto,
} from './settlements.dto.js';
import { SettlementsService } from './settlements.service.js';

const uuid = new ParseUUIDPipe();

/** M25 – M29. Every write needs an Idempotency-Key header. */
@Controller()
export class SettlementsController {
  constructor(private readonly settlements: SettlementsService) {}

  @Get('scopes/:scopeId/settle-options')
  options(@UserId() userId: string, @Param('scopeId', uuid) scopeId: string) {
    return this.settlements.options(userId, scopeId);
  }

  @Get('scopes/:scopeId/claims')
  list(@UserId() userId: string, @Param('scopeId', uuid) scopeId: string, @Query() q: ListClaimsQuery) {
    return this.settlements.list(userId, scopeId, q);
  }

  @Post('scopes/:scopeId/claims')
  create(
    @CurrentActor() actor: Actor,
    @Param('scopeId', uuid) scopeId: string,
    @Body() dto: CreateClaimDto,
    @IdempotencyKey() key?: string,
  ) {
    return this.settlements.create(actor, scopeId, dto, key);
  }

  @Post('scopes/:scopeId/claims/received')
  recordReceived(
    @CurrentActor() actor: Actor,
    @Param('scopeId', uuid) scopeId: string,
    @Body() dto: RecordReceivedDto,
    @IdempotencyKey() key?: string,
  ) {
    return this.settlements.recordReceived(actor, scopeId, dto, key);
  }

  @Post('scopes/:scopeId/reminders')
  @HttpCode(200)
  remind(@CurrentActor() actor: Actor, @Param('scopeId', uuid) scopeId: string, @Body() dto: ReminderDto) {
    return this.settlements.remind(actor, scopeId, dto.debtorMembershipId);
  }

  @Get('claims/:claimId')
  detail(@UserId() userId: string, @Param('claimId', uuid) claimId: string) {
    return this.settlements.detail(userId, claimId);
  }

  @Post('claims/:claimId/submit')
  @HttpCode(200)
  submit(@CurrentActor() actor: Actor, @Param('claimId', uuid) id: string, @Body() dto: SubmitClaimDto, @IdempotencyKey() key?: string) {
    return this.settlements.submit(actor, id, dto, key);
  }

  @Post('claims/:claimId/cancel')
  @HttpCode(200)
  cancel(@CurrentActor() actor: Actor, @Param('claimId', uuid) id: string, @Body() dto: ClaimActionDto, @IdempotencyKey() key?: string) {
    return this.settlements.cancel(actor, id, dto, key);
  }

  @Post('claims/:claimId/confirm')
  @HttpCode(200)
  confirm(@CurrentActor() actor: Actor, @Param('claimId', uuid) id: string, @Body() dto: ClaimActionDto, @IdempotencyKey() key?: string) {
    return this.settlements.confirm(actor, id, dto, key);
  }

  @Post('claims/:claimId/reject')
  @HttpCode(200)
  reject(@CurrentActor() actor: Actor, @Param('claimId', uuid) id: string, @Body() dto: RejectClaimDto, @IdempotencyKey() key?: string) {
    return this.settlements.reject(actor, id, dto, key);
  }

  @Post('claims/:claimId/reversal-requests')
  requestReversal(
    @CurrentActor() actor: Actor,
    @Param('claimId', uuid) id: string,
    @Body() dto: ReversalRequestDto,
    @IdempotencyKey() key?: string,
  ) {
    return this.settlements.requestReversal(actor, id, dto, key);
  }

  @Post('reversal-requests/:requestId/approve')
  @HttpCode(200)
  approve(@CurrentActor() actor: Actor, @Param('requestId', uuid) id: string, @IdempotencyKey() key?: string) {
    return this.settlements.decideReversal(actor, id, true, key);
  }

  @Post('reversal-requests/:requestId/decline')
  @HttpCode(200)
  decline(@CurrentActor() actor: Actor, @Param('requestId', uuid) id: string, @IdempotencyKey() key?: string) {
    return this.settlements.decideReversal(actor, id, false, key);
  }
}
