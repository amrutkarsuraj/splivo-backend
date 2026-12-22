import { createHmac, timingSafeEqual } from 'node:crypto';
import { mkdir, open, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { safeFilename, type DownloadAs, type ObjectStorage, type SignedUpload } from './object-storage.js';

/**
 * Development and test stand-in for R2 (TDD §10 "mock storage"). Files live on
 * local disk and are reached through /v1/dev-storage with HMAC-signed,
 * expiring URLs, so the mobile flow is the same as production. Never used
 * when NODE_ENV=production.
 */
export class LocalDiskStorage implements ObjectStorage {
  readonly driver = 'local' as const;
  readonly root: string;

  constructor(root: string, private readonly secret: string) {
    this.root = resolve(root);
  }

  path(key: string): string {
    if (!/^[a-z]\/[0-9a-f-]{36}$/.test(key)) throw new Error('Invalid object key');
    return join(this.root, key);
  }

  sign(method: 'PUT' | 'GET', key: string, exp: number, extra = ''): string {
    return createHmac('sha256', this.secret).update(`${method}\n${key}\n${exp}\n${extra}`).digest('base64url');
  }

  verify(method: 'PUT' | 'GET', key: string, exp: number, sig: string, extra = ''): boolean {
    if (!Number.isFinite(exp) || exp < Date.now() / 1000) return false;
    const want = Buffer.from(this.sign(method, key, exp, extra));
    const got = Buffer.from(sig);
    return want.length === got.length && timingSafeEqual(want, got);
  }

  private url(method: 'PUT' | 'GET', key: string, expiresIn: number, extra = '', query: Record<string, string> = {}) {
    const exp = Math.floor(Date.now() / 1000) + expiresIn;
    const q = new URLSearchParams({ ...query, exp: String(exp), sig: this.sign(method, key, exp, extra) });
    return `/v1/dev-storage/${key}?${q.toString()}`;
  }

  async signPut(key: string, contentType: string, byteSize: number): Promise<SignedUpload> {
    const extra = `${contentType}\n${byteSize}`;
    return {
      method: 'PUT',
      url: this.url('PUT', key, 900, extra, { type: contentType, size: String(byteSize) }),
      headers: { 'Content-Type': contentType },
    };
  }

  async signGet(key: string, expiresIn: number, download?: DownloadAs): Promise<string> {
    if (!download) return this.url('GET', key, expiresIn);
    const name = safeFilename(download.filename);
    // The download name and type are signed too, so they cannot be swapped.
    return this.url('GET', key, expiresIn, `${name}\n${download.contentType}`, { name, type: download.contentType });
  }

  async putObject(key: string, body: Buffer): Promise<void> {
    await writeFile(await this.ensureDir(key), body);
  }

  async head(key: string) {
    try {
      const s = await stat(this.path(key));
      return { size: s.size };
    } catch {
      return null;
    }
  }

  async readPrefix(key: string, bytes: number): Promise<Buffer> {
    const fh = await open(this.path(key), 'r');
    try {
      const buf = Buffer.alloc(bytes);
      const { bytesRead } = await fh.read(buf, 0, bytes, 0);
      return buf.subarray(0, bytesRead);
    } finally {
      await fh.close();
    }
  }

  async delete(key: string): Promise<void> {
    await rm(this.path(key), { force: true });
  }

  async ensureDir(key: string): Promise<string> {
    const p = this.path(key);
    await mkdir(dirname(p), { recursive: true });
    return p;
  }
}
