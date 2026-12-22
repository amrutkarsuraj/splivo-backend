import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { safeFilename, type DownloadAs, type ObjectStorage, type SignedUpload } from './object-storage.js';

export interface R2Config {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
}

/** Cloudflare R2 through its S3-compatible API. The bucket must stay private. */
export class R2Storage implements ObjectStorage {
  readonly driver = 'r2' as const;
  private readonly s3: S3Client;

  constructor(private readonly cfg: R2Config) {
    this.s3 = new S3Client({
      region: 'auto',
      endpoint: `https://${cfg.accountId}.r2.cloudflarestorage.com`,
      credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
    });
  }

  async signPut(key: string, contentType: string, byteSize: number, expiresIn: number): Promise<SignedUpload> {
    // Content type and length are part of the signature, so the client cannot swap them.
    const cmd = new PutObjectCommand({ Bucket: this.cfg.bucket, Key: key, ContentType: contentType, ContentLength: byteSize });
    return { method: 'PUT', url: await getSignedUrl(this.s3, cmd, { expiresIn }), headers: { 'Content-Type': contentType } };
  }

  signGet(key: string, expiresIn: number, download?: DownloadAs): Promise<string> {
    const cmd = new GetObjectCommand({
      Bucket: this.cfg.bucket,
      Key: key,
      ...(download
        ? { ResponseContentDisposition: `attachment; filename="${safeFilename(download.filename)}"`, ResponseContentType: download.contentType }
        : {}),
    });
    return getSignedUrl(this.s3, cmd, { expiresIn });
  }

  async putObject(key: string, body: Buffer, contentType: string): Promise<void> {
    await this.s3.send(new PutObjectCommand({ Bucket: this.cfg.bucket, Key: key, Body: body, ContentType: contentType }));
  }

  async head(key: string) {
    try {
      const r = await this.s3.send(new HeadObjectCommand({ Bucket: this.cfg.bucket, Key: key }));
      return { size: Number(r.ContentLength ?? 0), contentType: r.ContentType };
    } catch (e) {
      const status = (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
      if (status === 404) return null;
      throw e;
    }
  }

  async readPrefix(key: string, bytes: number): Promise<Buffer> {
    const r = await this.s3.send(new GetObjectCommand({ Bucket: this.cfg.bucket, Key: key, Range: `bytes=0-${bytes - 1}` }));
    return Buffer.from(await r.Body!.transformToByteArray());
  }

  async delete(key: string): Promise<void> {
    await this.s3.send(new DeleteObjectCommand({ Bucket: this.cfg.bucket, Key: key }));
  }
}
