import { ValidationPipe, type INestApplication } from '@nestjs/common';

// API contract (TDD §7): amounts travel as decimal integer strings, never JSON numbers.
(BigInt.prototype as unknown as { toJSON: () => string }).toJSON = function (this: bigint) {
  return this.toString();
};

/** Shared by main.ts and the HTTP tests so both run the same pipeline. */
export function configureApp(app: INestApplication): INestApplication {
  app.setGlobalPrefix('v1', { exclude: ['health/live', 'health/ready'] });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  return app;
}
