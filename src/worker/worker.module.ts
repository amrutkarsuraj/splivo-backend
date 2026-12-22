import { Injectable, Logger, Module, type OnApplicationShutdown } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { PrismaModule } from '../common/prisma/prisma.service.js';
import { StorageModule } from '../common/storage/storage.module.js';
import { JobHandlers } from './job-handlers.js';
import { JobRunner } from './job-runner.js';
import { OutboxDispatcher } from './outbox-dispatcher.js';
import { FcmPushSender, LogPushSender, PUSH_SENDER } from './push-sender.js';
import { Scheduler } from './scheduler.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

@Injectable()
export class WorkerLoop implements OnApplicationShutdown {
  private readonly logger = new Logger('Worker');
  private stopping = false;

  constructor(
    private readonly outbox: OutboxDispatcher,
    private readonly jobs: JobRunner,
    private readonly scheduler: Scheduler,
  ) {}

  /** One pass: schedule, deliver outbox, run due jobs. Returns whether anything happened. */
  async tick(): Promise<boolean> {
    await this.scheduler.tick();
    const dispatched = await this.outbox.dispatch();
    const ran = await this.jobs.runBatch();
    return dispatched + ran > 0;
  }

  async run() {
    this.logger.log('Worker started');
    while (!this.stopping) {
      try {
        if (!(await this.tick())) await sleep(2000);
      } catch (e) {
        this.logger.error(`Worker pass failed: ${String(e)}`);
        await sleep(5000);
      }
    }
  }

  onApplicationShutdown() {
    this.stopping = true;
  }
}

/** PUSH_DRIVER=fcm (default in production) or log (development). */
@Module({
  imports: [ConfigModule.forRoot({ isGlobal: true }), PrismaModule, StorageModule],
  providers: [
    OutboxDispatcher, JobRunner, JobHandlers, Scheduler, WorkerLoop,
    {
      provide: PUSH_SENDER,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const driver = config.get<string>('PUSH_DRIVER') ?? (config.get('NODE_ENV') === 'production' ? 'fcm' : 'log');
        return driver === 'fcm' ? new FcmPushSender() : new LogPushSender();
      },
    },
  ],
})
export class WorkerModule {}
