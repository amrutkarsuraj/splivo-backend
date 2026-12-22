import { NestFactory } from '@nestjs/core';
import { WorkerLoop, WorkerModule } from './worker/worker.module.js';

/** Separate process from the API, same codebase (TDD §2): `npm run start:worker`. */
async function bootstrap() {
  const app = await NestFactory.createApplicationContext(WorkerModule);
  app.enableShutdownHooks();
  await app.get(WorkerLoop).run();
  await app.close();
}
await bootstrap();
