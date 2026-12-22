import { Body, Controller, Get, HttpCode, Post, Req } from '@nestjs/common';
import { IsEmail, IsOptional, IsString, Length, Matches, MaxLength } from 'class-validator';
import type { Request } from 'express';
import { Public } from '../../common/auth/decorators.js';
import { Errors } from '../../common/http/errors.js';
import { StaffAuthService } from './staff-auth.service.js';
import { AllowStage, CurrentStaff, StaffController, StepUp, type StaffContext } from './staff-guard.js';

class LoginDto {
  @IsEmail()
  @MaxLength(254)
  email: string;

  @IsString()
  @Length(1, 200)
  password: string;
}

class SecondFactorDto {
  @IsOptional()
  @Matches(/^\d{6}$/, { message: 'code must be 6 digits' })
  code?: string;

  @IsOptional()
  @IsString()
  @Length(10, 20)
  recoveryCode?: string;
}

class ChangePasswordDto {
  @IsString()
  @Length(1, 200)
  currentPassword: string;

  @IsString()
  @Length(1, 200)
  newPassword: string;
}

const oneFactor = (dto: SecondFactorDto) => {
  if (!dto.code === !dto.recoveryCode) throw Errors.badRequest('MFA_INPUT', 'Send either code or recoveryCode');
  return dto;
};

/** A01 sign-in. Only `login` runs without a staff session. */
@Controller('admin/auth')
export class StaffLoginController {
  constructor(private readonly auth: StaffAuthService) {}

  @Public()
  @Post('login')
  @HttpCode(200)
  login(@Body() dto: LoginDto, @Req() req: Request) {
    return this.auth.login(dto.email, dto.password, req.header('user-agent'));
  }
}

@Controller('admin/auth')
@StaffController()
export class StaffAuthController {
  constructor(private readonly auth: StaffAuthService) {}

  @Post('mfa/setup')
  @HttpCode(200)
  @AllowStage('MFA_PENDING')
  setup(@CurrentStaff() staff: StaffContext) {
    if (staff.stage !== 'MFA_PENDING') throw Errors.conflict('MFA_ALREADY_ENROLLED');
    return this.auth.mfaSetup(staff);
  }

  @Post('mfa/verify')
  @HttpCode(200)
  @AllowStage('MFA_PENDING')
  verify(@CurrentStaff() staff: StaffContext, @Body() dto: SecondFactorDto) {
    if (staff.stage !== 'MFA_PENDING') throw Errors.conflict('ALREADY_SIGNED_IN', 'This session is already signed in');
    return this.auth.mfaVerify(staff, oneFactor(dto));
  }

  @Post('step-up')
  @HttpCode(200)
  @AllowStage('PASSWORD')
  stepUp(@CurrentStaff() staff: StaffContext, @Body() dto: SecondFactorDto) {
    return this.auth.stepUp(staff, oneFactor(dto));
  }

  @Post('password')
  @HttpCode(200)
  @AllowStage('PASSWORD')
  changePassword(@CurrentStaff() staff: StaffContext, @Body() dto: ChangePasswordDto) {
    return this.auth.changePassword(staff, dto.currentPassword, dto.newPassword);
  }

  @Post('recovery-codes')
  @HttpCode(200)
  @StepUp()
  recoveryCodes(@CurrentStaff() staff: StaffContext) {
    return this.auth.regenerateRecoveryCodes(staff);
  }

  @Post('logout')
  @HttpCode(200)
  @AllowStage('MFA_PENDING')
  logout(@CurrentStaff() staff: StaffContext) {
    return this.auth.logout(staff);
  }

  @Get('me')
  @AllowStage('PASSWORD')
  me(@CurrentStaff() staff: StaffContext) {
    return this.auth.me(staff);
  }
}
