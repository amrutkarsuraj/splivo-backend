import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { FirebaseAuthGuard } from '../../common/auth/firebase-auth.guard.js';
import { FirebaseService } from '../../common/auth/firebase.service.js';
import { AuthController } from './auth.controller.js';
import { AuthService } from './auth.service.js';

@Module({
  controllers: [AuthController],
  providers: [FirebaseService, AuthService, { provide: APP_GUARD, useClass: FirebaseAuthGuard }],
  exports: [FirebaseService],
})
export class AuthModule {}
