import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { AdminOpsService } from './admin-ops.service.js';
import { AdminSupportService } from './admin-support.service.js';
import { AdminController } from './admin.controller.js';
import { StaffAdminService } from './staff-admin.service.js';
import { StaffAuthController, StaffLoginController } from './staff-auth.controller.js';
import { StaffAuthService } from './staff-auth.service.js';
import { StaffGuard } from './staff-guard.js';

/** Step 7: staff identity realm (A01) and the admin APIs (A02 – A08). */
@Module({
  imports: [AuthModule],
  controllers: [StaffLoginController, StaffAuthController, AdminController],
  providers: [StaffGuard, StaffAuthService, StaffAdminService, AdminOpsService, AdminSupportService],
})
export class AdminModule {}
