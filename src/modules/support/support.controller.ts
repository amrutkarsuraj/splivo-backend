import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { IsIn, IsOptional, IsString, IsUUID, Length } from 'class-validator';
import { Auth, UserId } from '../../common/auth/decorators.js';
import type { AuthContext } from '../../common/auth/auth.types.js';
import { CurrentActor, type Actor } from '../../common/http/request-context.js';
import { SupportService } from './support.service.js';

const uuid = new ParseUUIDPipe();

class CreateTicketDto {
  @IsString()
  @Length(3, 120)
  subject: string;

  @IsString()
  @Length(1, 4000)
  body: string;

  /** The group or friend ledger this is about, if any (members only). */
  @IsOptional()
  @IsUUID()
  scopeId?: string;
}

class MessageDto {
  @IsString()
  @Length(1, 4000)
  body: string;
}

class DisputeDto {
  @IsUUID()
  scopeId: string;

  @IsOptional()
  @IsUUID()
  expenseId?: string;

  @IsOptional()
  @IsUUID()
  claimId?: string;

  @IsString()
  @Length(5, 2000)
  reason: string;
}

class AccountRequestDto {
  @IsIn(['EXPORT', 'DELETE'])
  kind: 'EXPORT' | 'DELETE';
}

/** M45 and M46. */
@Controller()
export class SupportController {
  constructor(private readonly support: SupportService) {}

  @Post('support/tickets')
  createTicket(@CurrentActor() actor: Actor, @Body() dto: CreateTicketDto) {
    return this.support.createTicket(actor, dto);
  }

  @Get('support/tickets')
  tickets(@UserId() userId: string) {
    return this.support.tickets(userId);
  }

  @Get('support/tickets/:ticketId')
  ticket(@UserId() userId: string, @Param('ticketId', uuid) id: string) {
    return this.support.ticket(userId, id);
  }

  @Post('support/tickets/:ticketId/messages')
  reply(@CurrentActor() actor: Actor, @Param('ticketId', uuid) id: string, @Body() dto: MessageDto) {
    return this.support.reply(actor, id, dto.body);
  }

  @Post('disputes')
  dispute(@CurrentActor() actor: Actor, @Body() dto: DisputeDto) {
    return this.support.raiseDispute(actor, dto);
  }

  @Get('me/sessions')
  sessions(@Auth() auth: AuthContext) {
    return this.support.sessions(auth.userId!, auth.deviceId);
  }

  @Post('me/sessions/:sessionId/revoke')
  @HttpCode(200)
  revoke(@CurrentActor() actor: Actor, @Param('sessionId', uuid) id: string) {
    return this.support.revokeSession(actor, id);
  }

  @Get('me/deletion-check')
  deletionCheck(@UserId() userId: string) {
    return this.support.deletionCheck(userId);
  }

  @Get('me/account-requests')
  accountRequests(@UserId() userId: string) {
    return this.support.accountRequests(userId);
  }

  @Post('me/account-requests')
  requestAccountAction(@CurrentActor() actor: Actor, @Auth() auth: AuthContext, @Body() dto: AccountRequestDto) {
    return this.support.requestAccountAction(actor, auth, dto.kind);
  }
}
