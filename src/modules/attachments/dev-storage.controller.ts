import { Controller, Get, Inject, Param, Put, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { createReadStream, createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Public } from '../../common/auth/decorators.js';
import { Errors } from '../../common/http/errors.js';
import { LocalDiskStorage } from '../../common/storage/local.storage.js';
import { OBJECT_STORAGE, type ObjectStorage } from '../../common/storage/object-storage.js';

/**
 * Local stand-in for R2's signed URLs. Authorised only by the HMAC signature
 * and expiry in the query string, like a presigned URL. 404 unless the local
 * driver is active (never in production).
 */
@Controller('dev-storage')
@Public()
export class DevStorageController {
  constructor(@Inject(OBJECT_STORAGE) private readonly storage: ObjectStorage) {}

  private local(): LocalDiskStorage {
    if (!(this.storage instanceof LocalDiskStorage)) throw Errors.notFound();
    return this.storage;
  }

  @Put(':prefix/:id')
  async put(
    @Param('prefix') prefix: string,
    @Param('id') id: string,
    @Query() q: Record<string, string>,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const local = this.local();
    const key = `${prefix}/${id}`;
    const size = Number(q.size);
    if (!local.verify('PUT', key, Number(q.exp), q.sig ?? '', `${q.type}\n${q.size}`)) throw Errors.forbidden('SIGNATURE_INVALID');
    if (req.header('content-type') !== q.type) throw Errors.badRequest('CONTENT_TYPE_MISMATCH');
    // Like a presigned URL with a signed Content-Length: the declared length must match.
    const declared = req.header('content-length');
    if (declared !== undefined && Number(declared) !== size) throw Errors.badRequest('UPLOAD_SIZE_MISMATCH');
    const path = await local.ensureDir(key);
    let received = 0;
    req.on('data', (chunk: Buffer) => {
      received += chunk.length;
      if (received > size) req.destroy(new Error('Upload larger than signed size'));
    });
    try {
      await pipeline(req, createWriteStream(path));
    } catch {
      await rm(path, { force: true });
      throw Errors.badRequest('UPLOAD_TOO_LARGE');
    }
    res.status(200).end();
  }

  @Get(':prefix/:id')
  get(@Param('prefix') prefix: string, @Param('id') id: string, @Query() q: Record<string, string>, @Res() res: Response) {
    const local = this.local();
    const key = `${prefix}/${id}`;
    const download = q.name !== undefined ? `${q.name}\n${q.type}` : '';
    if (!local.verify('GET', key, Number(q.exp), q.sig ?? '', download)) throw Errors.forbidden('SIGNATURE_INVALID');
    res.setHeader('Cache-Control', 'private, max-age=60');
    if (download) {
      res.setHeader('Content-Type', q.type);
      res.setHeader('Content-Disposition', `attachment; filename="${q.name}"`);
    }
    createReadStream(local.path(key))
      .on('error', () => res.status(404).end())
      .pipe(res);
  }
}
