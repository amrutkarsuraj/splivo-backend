import { Global, Logger, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import { LocalDiskStorage } from './local.storage.js';
import { OBJECT_STORAGE, type ObjectStorage } from './object-storage.js';
import { R2Storage } from './r2.storage.js';

/** STORAGE_DRIVER=r2 (required in production) or local (development/tests). */
@Global()
@Module({
  providers: [
    {
      provide: OBJECT_STORAGE,
      inject: [ConfigService],
      useFactory: (config: ConfigService): ObjectStorage => {
        const production = config.get('NODE_ENV') === 'production';
        const driver = config.get<string>('STORAGE_DRIVER') ?? (production ? 'r2' : 'local');
        if (driver === 'r2') {
          return new R2Storage({
            accountId: config.getOrThrow('R2_ACCOUNT_ID'),
            accessKeyId: config.getOrThrow('R2_ACCESS_KEY_ID'),
            secretAccessKey: config.getOrThrow('R2_SECRET_ACCESS_KEY'),
            bucket: config.getOrThrow('R2_BUCKET'),
          });
        }
        if (production) throw new Error('STORAGE_DRIVER=local is not allowed in production');
        const secret =
          config.get<string>('STORAGE_LOCAL_SECRET') ??
          createHash('sha256').update(`splivo-dev-storage:${config.get('DATABASE_URL') ?? ''}`).digest('hex');
        new Logger('Storage').warn('Using local disk storage for receipts (development only)');
        return new LocalDiskStorage(config.get<string>('STORAGE_LOCAL_DIR') ?? '.local-storage', secret);
      },
    },
  ],
  exports: [OBJECT_STORAGE],
})
export class StorageModule {}
