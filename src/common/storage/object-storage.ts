/**
 * Private receipt storage (TDD §8). Clients upload and download directly with
 * short-lived signed URLs; the API never proxies image bytes in production and
 * the app never sees storage credentials. Object keys are random: no names,
 * UPI IDs or amounts.
 */
export interface SignedUpload {
  method: 'PUT';
  /** Absolute (R2) or path-absolute (local dev); clients resolve it against the API base. */
  url: string;
  headers: Record<string, string>;
}

export interface DownloadAs {
  filename: string;
  contentType: string;
}

/** Only safe filename characters, so it can sit in a Content-Disposition header unquoted-safe. */
export function safeFilename(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 100) || 'download';
}

export interface ObjectStorage {
  readonly driver: 'r2' | 'local';
  signPut(key: string, contentType: string, byteSize: number, expiresInSec: number): Promise<SignedUpload>;
  /** `download` makes the browser save the file under that name with that type (CSV exports). */
  signGet(key: string, expiresInSec: number, download?: DownloadAs): Promise<string>;
  /** Server-side write, for files the worker produces (CSV exports). Never for user uploads. */
  putObject(key: string, body: Buffer, contentType: string): Promise<void>;
  head(key: string): Promise<{ size: number; contentType?: string } | null>;
  /** First `bytes` bytes, for file-signature checks. */
  readPrefix(key: string, bytes: number): Promise<Buffer>;
  delete(key: string): Promise<void>;
}

export const OBJECT_STORAGE = Symbol('OBJECT_STORAGE');

/** Magic numbers for the only receipt types accepted (BR-12). */
export function sniffImage(prefix: Buffer): 'image/jpeg' | 'image/png' | null {
  if (prefix.length >= 3 && prefix[0] === 0xff && prefix[1] === 0xd8 && prefix[2] === 0xff) return 'image/jpeg';
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (prefix.length >= 8 && png.every((b, i) => prefix[i] === b)) return 'image/png';
  return null;
}
