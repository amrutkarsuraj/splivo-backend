import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { RequestIdMiddleware } from './common/http/request-context.js';
import { PrismaModule } from './common/prisma/prisma.service.js';
import { AuthModule } from './modules/auth/auth.module.js';
import { FriendsModule } from './modules/friends/friends.module.js';
import { GroupsModule } from './modules/groups/groups.module.js';
import { HealthController } from './modules/health/health.controller.js';
import { InvitesModule } from './modules/invites/invites.module.js';
import { LedgerModule } from './modules/ledger/ledger.module.js';
import { ScopesModule } from './modules/scopes/scopes.module.js';
import { SettlementsModule } from './modules/settlements/settlements.module.js';
import { AttachmentsModule } from './modules/attachments/attachments.module.js';
import { NotificationsModule } from './modules/notifications/notifications.module.js';
import { SyncModule } from './modules/sync/sync.module.js';
import { StorageModule } from './common/storage/storage.module.js';
import { PersonalModule } from './modules/personal/personal.module.js';
import { RecurringModule } from './modules/recurring/recurring.module.js';
import { ReportsModule } from './modules/reports/reports.module.js';
import { SupportModule } from './modules/support/support.module.js';
import { AdminModule } from './modules/admin/admin.module.js';

@Module({
  imports: [ConfigModule.forRoot({ isGlobal: true }), PrismaModule, AuthModule, GroupsModule, InvitesModule, FriendsModule, LedgerModule, ScopesModule, SettlementsModule, StorageModule, AttachmentsModule, NotificationsModule, SyncModule, PersonalModule, RecurringModule, ReportsModule, SupportModule, AdminModule],
  controllers: [HealthController],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RequestIdMiddleware).forRoutes('*path');
  }
}
