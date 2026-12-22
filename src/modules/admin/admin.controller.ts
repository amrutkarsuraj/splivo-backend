import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query, StreamableFile } from '@nestjs/common';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { AdminOpsService } from './admin-ops.service.js';
import { AdminSupportService } from './admin-support.service.js';
import { StaffAdminService } from './staff-admin.service.js';
import { CurrentStaff, Requires, StaffController, StepUp, type StaffContext } from './staff-guard.js';

const uuid = new ParseUUIDPipe();
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const toBool = ({ value }: { value: unknown }) => (value === 'true' || value === true ? true : value === 'false' || value === false ? false : value);

class PageQuery {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

class RangeQuery {
  @IsOptional()
  @Matches(DATE)
  from?: string;

  @IsOptional()
  @Matches(DATE)
  to?: string;
}

/** Every privileged change carries a human reason (A03, A07). */
class ReasonDto {
  @IsString()
  @Length(5, 500)
  reason: string;
}

class UsersQuery extends PageQuery {
  @IsOptional()
  @IsString()
  @MaxLength(254)
  q?: string;

  @IsOptional()
  @IsIn(['ACTIVE', 'SUSPENDED', 'DELETION_PENDING', 'ANONYMIZED'])
  status?: string;
}

class AccountRequestsQuery extends PageQuery {
  @IsOptional()
  @IsIn(['PENDING', 'IN_REVIEW', 'COMPLETED', 'REJECTED'])
  status?: string;
}

class AccountRequestUpdateDto extends ReasonDto {
  @IsIn(['IN_REVIEW', 'COMPLETED', 'REJECTED'])
  status: 'IN_REVIEW' | 'COMPLETED' | 'REJECTED';
}

class GroupsQuery extends PageQuery {
  @IsOptional()
  @IsString()
  @MaxLength(120)
  q?: string;

  @IsOptional()
  @IsIn(['ACTIVE', 'ARCHIVED', 'FROZEN'])
  status?: string;

  @IsOptional()
  @Transform(toBool)
  @IsBoolean()
  flagged?: boolean;
}

class TicketsQuery extends PageQuery {
  @IsOptional()
  @IsIn(['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED'])
  status?: string;

  @IsOptional()
  @IsIn(['me', 'none', 'any'])
  assigned?: 'me' | 'none' | 'any';

  @IsOptional()
  @Transform(toBool)
  @IsBoolean()
  disputes?: boolean;
}

class AssignDto {
  @IsOptional()
  @IsUUID()
  staffId?: string;
}

class ReplyDto {
  @IsString()
  @Length(1, 4000)
  body: string;
}

class TicketStatusDto {
  @IsIn(['IN_PROGRESS', 'RESOLVED', 'CLOSED'])
  status: 'IN_PROGRESS' | 'RESOLVED' | 'CLOSED';

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

class ResolveDisputeDto {
  @IsIn(['RESOLVED', 'REJECTED'])
  outcome: 'RESOLVED' | 'REJECTED';

  /** Shown to the person who raised the ticket. */
  @IsString()
  @Length(5, 2000)
  note: string;
}

class JobsQuery extends PageQuery {
  @IsOptional()
  @IsIn(['QUEUED', 'RUNNING', 'DONE', 'FAILED'])
  status?: string;

  @IsOptional()
  @Matches(/^[A-Z_]{1,40}$/)
  kind?: string;
}

class FlagDto extends ReasonDto {
  @IsBoolean()
  enabled: boolean;
}

class CreateStaffDto extends ReasonDto {
  @IsEmail()
  @MaxLength(254)
  email: string;

  @IsArray()
  @ArrayMaxSize(5)
  @IsString({ each: true })
  roles: string[];
}

class StaffRolesDto extends ReasonDto {
  @IsArray()
  @ArrayMaxSize(5)
  @IsString({ each: true })
  roles: string[];
}

class StaffStatusDto extends ReasonDto {
  @IsIn(['ACTIVE', 'DISABLED'])
  status: 'ACTIVE' | 'DISABLED';
}

class AuditQuery extends PageQuery {
  @IsOptional()
  @IsIn(['staff', 'user', 'system'])
  actor?: 'staff' | 'user' | 'system';

  @IsOptional()
  @IsUUID()
  staffId?: string;

  @IsOptional()
  @IsUUID()
  userId?: string;

  @IsOptional()
  @Matches(/^[A-Z_]{1,60}$/)
  action?: string;

  @IsOptional()
  @IsUUID()
  targetId?: string;

  @IsOptional()
  @Matches(DATE)
  from?: string;

  @IsOptional()
  @Matches(DATE)
  to?: string;
}

class AuditExportDto extends AuditQuery {
  @IsString()
  @Length(5, 500)
  reason: string;
}

/** A02 – A08. Every route needs a staff session, a role permission, and for changes a reason. */
@Controller('admin')
@StaffController()
export class AdminController {
  constructor(
    private readonly ops: AdminOpsService,
    private readonly support: AdminSupportService,
    private readonly staffAdmin: StaffAdminService,
  ) {}

  // A02
  @Get('dashboard')
  @Requires('dashboard.read')
  dashboard(@Query() q: RangeQuery) {
    return this.ops.dashboard(q.from, q.to);
  }

  // A03
  @Get('users')
  @Requires('users.read')
  users(@Query() q: UsersQuery) {
    return this.ops.users(q);
  }

  @Get('users/:userId')
  @Requires('users.read')
  user(@CurrentStaff() s: StaffContext, @Param('userId', uuid) userId: string) {
    return this.ops.user(s, userId);
  }

  @Post('users/:userId/suspend')
  @HttpCode(200)
  @Requires('users.suspend')
  @StepUp()
  suspend(@CurrentStaff() s: StaffContext, @Param('userId', uuid) userId: string, @Body() dto: ReasonDto) {
    return this.ops.setUserStatus(s, userId, true, dto.reason);
  }

  @Post('users/:userId/reinstate')
  @HttpCode(200)
  @Requires('users.suspend')
  @StepUp()
  reinstate(@CurrentStaff() s: StaffContext, @Param('userId', uuid) userId: string, @Body() dto: ReasonDto) {
    return this.ops.setUserStatus(s, userId, false, dto.reason);
  }

  @Get('account-requests')
  @Requires('account_requests.manage')
  accountRequests(@Query() q: AccountRequestsQuery) {
    return this.ops.accountRequests(q);
  }

  @Post('account-requests/:id')
  @HttpCode(200)
  @Requires('account_requests.manage')
  @StepUp()
  updateAccountRequest(@CurrentStaff() s: StaffContext, @Param('id', uuid) id: string, @Body() dto: AccountRequestUpdateDto) {
    return this.ops.updateAccountRequest(s, id, dto.status, dto.reason);
  }

  // A04
  @Get('groups')
  @Requires('groups.read')
  groups(@Query() q: GroupsQuery) {
    return this.ops.groups(q);
  }

  @Post('scopes/:scopeId/freeze')
  @HttpCode(200)
  @Requires('groups.freeze')
  @StepUp()
  freeze(@CurrentStaff() s: StaffContext, @Param('scopeId', uuid) scopeId: string, @Body() dto: ReasonDto) {
    return this.ops.setScopeFrozen(s, scopeId, true, dto.reason);
  }

  @Post('scopes/:scopeId/unfreeze')
  @HttpCode(200)
  @Requires('groups.freeze')
  @StepUp()
  unfreeze(@CurrentStaff() s: StaffContext, @Param('scopeId', uuid) scopeId: string, @Body() dto: ReasonDto) {
    return this.ops.setScopeFrozen(s, scopeId, false, dto.reason);
  }

  // A05
  @Get('tickets')
  @Requires('tickets.read')
  tickets(@CurrentStaff() s: StaffContext, @Query() q: TicketsQuery) {
    return this.support.tickets(s, q);
  }

  @Get('tickets/:ticketId')
  @Requires('tickets.read')
  ticket(@CurrentStaff() s: StaffContext, @Param('ticketId', uuid) id: string) {
    return this.support.ticket(s, id);
  }

  /** POST because it writes an audit entry with the reason. */
  @Post('tickets/:ticketId/case')
  @HttpCode(200)
  @Requires('groups.case_view')
  caseView(@CurrentStaff() s: StaffContext, @Param('ticketId', uuid) id: string, @Body() dto: ReasonDto) {
    return this.support.caseView(s, id, dto.reason);
  }

  @Post('tickets/:ticketId/assign')
  @HttpCode(200)
  @Requires('tickets.write')
  assign(@CurrentStaff() s: StaffContext, @Param('ticketId', uuid) id: string, @Body() dto: AssignDto) {
    return this.support.assign(s, id, dto.staffId);
  }

  @Post('tickets/:ticketId/messages')
  @Requires('tickets.write')
  reply(@CurrentStaff() s: StaffContext, @Param('ticketId', uuid) id: string, @Body() dto: ReplyDto) {
    return this.support.reply(s, id, dto.body);
  }

  @Post('tickets/:ticketId/status')
  @HttpCode(200)
  @Requires('tickets.write')
  ticketStatus(@CurrentStaff() s: StaffContext, @Param('ticketId', uuid) id: string, @Body() dto: TicketStatusDto) {
    return this.support.setStatus(s, id, dto.status, dto.reason);
  }

  @Post('tickets/:ticketId/dispute')
  @HttpCode(200)
  @Requires('disputes.resolve')
  resolveDispute(@CurrentStaff() s: StaffContext, @Param('ticketId', uuid) id: string, @Body() dto: ResolveDisputeDto) {
    return this.support.resolveDispute(s, id, dto.outcome, dto.note);
  }

  // A06
  @Get('jobs')
  @Requires('jobs.read')
  jobs(@Query() q: JobsQuery) {
    return this.ops.jobs(q);
  }

  @Post('jobs/:jobId/retry')
  @HttpCode(200)
  @Requires('jobs.retry')
  retry(@CurrentStaff() s: StaffContext, @Param('jobId', uuid) id: string, @Body() dto: ReasonDto) {
    return this.ops.retryJob(s, id, dto.reason);
  }

  @Get('notifications/stats')
  @Requires('jobs.read')
  notificationStats(@Query() q: RangeQuery) {
    return this.ops.notificationStats(q.from, q.to);
  }

  // A07
  @Get('flags')
  @Requires('flags.read')
  flags() {
    return this.ops.flags();
  }

  @Post('flags/:code')
  @HttpCode(200)
  @Requires('flags.write')
  @StepUp()
  setFlag(@CurrentStaff() s: StaffContext, @Param('code') code: string, @Body() dto: FlagDto) {
    return this.ops.setFlag(s, code, dto.enabled, dto.reason);
  }

  @Get('roles')
  @Requires('staff.manage')
  roles() {
    return this.staffAdmin.roles();
  }

  @Get('staff')
  @Requires('staff.manage')
  staff() {
    return this.staffAdmin.list();
  }

  @Post('staff')
  @Requires('staff.manage')
  @StepUp()
  createStaff(@CurrentStaff() s: StaffContext, @Body() dto: CreateStaffDto) {
    return this.staffAdmin.create(s, dto.email, dto.roles, dto.reason);
  }

  @Post('staff/:staffId/roles')
  @HttpCode(200)
  @Requires('staff.manage')
  @StepUp()
  staffRoles(@CurrentStaff() s: StaffContext, @Param('staffId', uuid) id: string, @Body() dto: StaffRolesDto) {
    return this.staffAdmin.setRoles(s, id, dto.roles, dto.reason);
  }

  @Post('staff/:staffId/status')
  @HttpCode(200)
  @Requires('staff.manage')
  @StepUp()
  staffStatus(@CurrentStaff() s: StaffContext, @Param('staffId', uuid) id: string, @Body() dto: StaffStatusDto) {
    return this.staffAdmin.setStatus(s, id, dto.status, dto.reason);
  }

  @Post('staff/:staffId/revoke-sessions')
  @HttpCode(200)
  @Requires('staff.manage')
  @StepUp()
  revokeStaffSessions(@CurrentStaff() s: StaffContext, @Param('staffId', uuid) id: string, @Body() dto: ReasonDto) {
    return this.staffAdmin.revokeSessions(s, id, dto.reason);
  }

  @Post('staff/:staffId/reset-credentials')
  @HttpCode(200)
  @Requires('staff.manage')
  @StepUp()
  resetCredentials(@CurrentStaff() s: StaffContext, @Param('staffId', uuid) id: string, @Body() dto: ReasonDto) {
    return this.staffAdmin.resetCredentials(s, id, dto.reason);
  }

  // A08
  @Get('audit')
  @Requires('audit.read')
  audit(@Query() q: AuditQuery) {
    return this.ops.audit(q);
  }

  @Post('audit/export')
  @HttpCode(200)
  @Requires('audit.export')
  @StepUp()
  async exportAudit(@CurrentStaff() s: StaffContext, @Body() dto: AuditExportDto) {
    const { reason, page: _p, limit: _l, ...filters } = dto;
    const csv = await this.ops.exportAudit(s, filters, reason);
    return new StreamableFile(csv, { type: 'text/csv; charset=utf-8', disposition: 'attachment; filename="splivo-audit.csv"' });
  }
}
