import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { UserId } from '../../common/auth/decorators.js';
import { CurrentActor, type Actor } from '../../common/http/request-context.js';
import { CreateAttachmentDto, LinkReceiptDto } from './attachments.dto.js';
import { AttachmentsService } from './attachments.service.js';

const uuid = new ParseUUIDPipe();

@Controller()
export class AttachmentsController {
  constructor(private readonly attachments: AttachmentsService) {}

  @Post('attachments')
  stage(@CurrentActor() actor: Actor, @Body() dto: CreateAttachmentDto) {
    return this.attachments.stage(actor, dto);
  }

  @Post('attachments/:id/finalize')
  @HttpCode(200)
  finalize(@CurrentActor() actor: Actor, @Param('id', uuid) id: string) {
    return this.attachments.finalize(actor, id);
  }

  @Get('attachments/:id/url')
  url(@UserId() userId: string, @Param('id', uuid) id: string) {
    return this.attachments.readUrl(userId, id);
  }

  @Delete('attachments/:id')
  remove(@CurrentActor() actor: Actor, @Param('id', uuid) id: string) {
    return this.attachments.remove(actor, id);
  }

  @Get('expenses/:expenseId/receipts')
  list(@UserId() userId: string, @Param('expenseId', uuid) expenseId: string) {
    return this.attachments.listForExpense(userId, expenseId);
  }

  @Post('expenses/:expenseId/receipts')
  @HttpCode(200)
  link(@CurrentActor() actor: Actor, @Param('expenseId', uuid) expenseId: string, @Body() dto: LinkReceiptDto) {
    return this.attachments.linkToExpense(actor, expenseId, dto.attachmentId);
  }

  @Get('personal/entries/:entryId/receipts')
  listPersonal(@UserId() userId: string, @Param('entryId', uuid) entryId: string) {
    return this.attachments.listForPersonal(userId, entryId);
  }

  @Post('personal/entries/:entryId/receipts')
  @HttpCode(200)
  linkPersonal(@CurrentActor() actor: Actor, @Param('entryId', uuid) entryId: string, @Body() dto: LinkReceiptDto) {
    return this.attachments.linkToPersonal(actor, entryId, dto.attachmentId);
  }
}
