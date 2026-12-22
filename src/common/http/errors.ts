import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  HttpException,
  HttpStatus,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';

/**
 * API error body (TDD §7): { code, message, ...extra }. 404 is also used for
 * records the caller may not see, so existence is never revealed (BR-50).
 */
type Extra = Record<string, unknown>;
const body = (code: string, message: string | undefined, extra?: Extra) => ({ code, message: message ?? code, ...extra });

export const Errors = {
  badRequest: (code: string, message?: string) => new BadRequestException(body(code, message)),
  forbidden: (code = 'FORBIDDEN', message = 'You do not have permission to do this') =>
    new ForbiddenException(body(code, message)),
  notFound: (code = 'NOT_FOUND', message = 'Not found') => new NotFoundException(body(code, message)),
  conflict: (code: string, message?: string, extra?: Extra) => new ConflictException(body(code, message, extra)),
  /** 422: well-formed request that breaks a business rule. */
  rule: (code: string, message?: string, extra?: Extra) =>
    new UnprocessableEntityException(body(code, message, extra)),
  gone: (code: string, message?: string) => new GoneException(body(code, message)),
  tooMany: (code: string, message?: string) =>
    new HttpException(body(code, message), HttpStatus.TOO_MANY_REQUESTS),
  unauthorized: (code: string, message?: string) => new UnauthorizedException(body(code, message)),
  /** 503: an operator paused this feature (A07 kill switch). */
  paused: (message: string) => new ServiceUnavailableException(body('FEATURE_PAUSED', message)),
};

/** Prisma unique-constraint violation. */
export function isUniqueViolation(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { code?: string }).code === 'P2002';
}
