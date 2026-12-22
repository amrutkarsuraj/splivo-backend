import { Module } from '@nestjs/common';
import { AttachmentsController } from './attachments.controller.js';
import { AttachmentsService } from './attachments.service.js';
import { DevStorageController } from './dev-storage.controller.js';

@Module({ controllers: [AttachmentsController, DevStorageController], providers: [AttachmentsService] })
export class AttachmentsModule {}
