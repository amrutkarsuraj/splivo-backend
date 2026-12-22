import { Body, Controller, Get, HttpCode, Patch, Post } from '@nestjs/common';
import { AllowUnregistered, Auth, UserId } from '../../common/auth/decorators.js';
import type { AuthContext } from '../../common/auth/auth.types.js';
import { BootstrapDto, UpdateProfileDto } from './auth.dto.js';
import { AuthService } from './auth.service.js';

@Controller()
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  /** M01–M03: verified UID → internal user, session and profile status. */
  @Post('auth/bootstrap')
  @HttpCode(200)
  @AllowUnregistered()
  bootstrap(@Auth() auth: AuthContext, @Body() body: BootstrapDto) {
    return this.auth.bootstrap(auth, body.displayName);
  }

  @Get('me')
  me(@UserId() userId: string) {
    return this.auth.me(userId);
  }

  /** M43: name and optional, unverified UPI ID. Google identity is not editable here. */
  @Patch('me')
  update(@UserId() userId: string, @Body() body: UpdateProfileDto) {
    return this.auth.updateProfile(userId, body);
  }
}
