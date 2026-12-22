import { createParamDecorator, ExecutionContext, SetMetadata } from '@nestjs/common';
import type { Request } from 'express';
import type { AuthContext } from './auth.types.js';

export const IS_PUBLIC = 'splivo:public';
export const ALLOW_UNREGISTERED = 'splivo:allowUnregistered';

/** No token required (health checks only). */
export const Public = () => SetMetadata(IS_PUBLIC, true);

/** Token required, but the internal user may not exist yet (bootstrap). */
export const AllowUnregistered = () => SetMetadata(ALLOW_UNREGISTERED, true);

export const Auth = createParamDecorator((_: unknown, ctx: ExecutionContext): AuthContext => {
  return ctx.switchToHttp().getRequest<Request>().auth!;
});

/** The verified internal user ID. Only use on routes that require registration. */
export const UserId = createParamDecorator((_: unknown, ctx: ExecutionContext): string => {
  return ctx.switchToHttp().getRequest<Request>().auth!.userId!;
});
