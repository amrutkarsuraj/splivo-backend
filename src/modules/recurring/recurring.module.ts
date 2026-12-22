import { Module } from '@nestjs/common';
import { ExpensesService } from '../expenses/expenses.service.js';
import { PersonalModule } from '../personal/personal.module.js';
import { RecurringController } from './recurring.controller.js';
import { RecurringService } from './recurring.service.js';

@Module({ imports: [PersonalModule], controllers: [RecurringController], providers: [RecurringService, ExpensesService] })
export class RecurringModule {}
