import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { IsIn, IsOptional } from 'class-validator';
import { UserId } from '../../common/auth/decorators.js';
import { CurrentActor, IdempotencyKey, type Actor } from '../../common/http/request-context.js';
import {
  ExpenseInputDto,
  ListExpensesQuery,
  ReverseExpenseDto,
  UpdateExpenseDto,
} from '../expenses/expenses.dto.js';
import { ExpensesService } from '../expenses/expenses.service.js';
import { ScopesService } from './scopes.service.js';

const uuid = new ParseUUIDPipe();

class CategoriesQuery {
  @IsOptional()
  @IsIn(['shared', 'personal'])
  for?: 'shared' | 'personal';
}

/** /scopes/{id}/… works for both groups and direct friend scopes (TDD §7). */
@Controller()
export class ScopesController {
  constructor(
    private readonly scopes: ScopesService,
    private readonly expenses: ExpensesService,
  ) {}

  @Get('categories')
  categories(@Query() q: CategoriesQuery) {
    return this.scopes.categories(q.for ?? 'shared');
  }

  @Get('scopes/:scopeId')
  summary(@UserId() userId: string, @Param('scopeId', uuid) scopeId: string) {
    return this.scopes.summary(userId, scopeId);
  }

  @Get('scopes/:scopeId/balances')
  balances(@UserId() userId: string, @Param('scopeId', uuid) scopeId: string) {
    return this.scopes.balances(userId, scopeId);
  }

  @Get('scopes/:scopeId/expenses')
  list(@UserId() userId: string, @Param('scopeId', uuid) scopeId: string, @Query() q: ListExpensesQuery) {
    return this.expenses.list(userId, scopeId, q);
  }

  @Post('scopes/:scopeId/expenses/preview')
  @HttpCode(200)
  preview(@UserId() userId: string, @Param('scopeId', uuid) scopeId: string, @Body() dto: ExpenseInputDto) {
    return this.expenses.preview(userId, scopeId, dto);
  }

  @Post('scopes/:scopeId/expenses')
  create(
    @CurrentActor() actor: Actor,
    @Param('scopeId', uuid) scopeId: string,
    @Body() dto: ExpenseInputDto,
    @IdempotencyKey() key?: string,
  ) {
    return this.expenses.create(actor, scopeId, dto, key);
  }

  @Get('expenses/:expenseId')
  detail(@UserId() userId: string, @Param('expenseId', uuid) expenseId: string) {
    return this.expenses.detail(userId, expenseId);
  }

  @Patch('expenses/:expenseId')
  update(
    @CurrentActor() actor: Actor,
    @Param('expenseId', uuid) expenseId: string,
    @Body() dto: UpdateExpenseDto,
    @IdempotencyKey() key?: string,
  ) {
    return this.expenses.update(actor, expenseId, dto, key);
  }

  @Post('expenses/:expenseId/reverse')
  @HttpCode(200)
  reverse(
    @CurrentActor() actor: Actor,
    @Param('expenseId', uuid) expenseId: string,
    @Body() dto: ReverseExpenseDto,
    @IdempotencyKey() key?: string,
  ) {
    return this.expenses.reverse(actor, expenseId, dto, key);
  }
}
