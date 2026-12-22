import { Module } from '@nestjs/common';
import { ExpensesService } from '../expenses/expenses.service.js';
import { ScopesController } from './scopes.controller.js';
import { ScopesService } from './scopes.service.js';

@Module({ controllers: [ScopesController], providers: [ScopesService, ExpensesService] })
export class ScopesModule {}
