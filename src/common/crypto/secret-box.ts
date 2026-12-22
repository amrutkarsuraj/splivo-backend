import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

/**
 * AES-256-GCM for small secrets at rest. Format: base64url(iv[12] | tag[16] |
 * ciphertext). Each use has its own key variable (base64, 32 bytes):
 * PUSH_TOKEN_KEY for FCM device tokens, STAFF_TOTP_KEY for staff MFA secrets.
 * Production refuses to start without it.
 */
export class SecretBox {
  private constructor(private readonly key: Buffer) {}

  static fromEnv(
    env: Record<string, string | undefined>,
    variable: 'PUSH_TOKEN_KEY' | 'STAFF_TOTP_KEY' = 'PUSH_TOKEN_KEY',
  ): SecretBox {
    const value = env[variable];
    if (value) {
      const key = Buffer.from(value, 'base64');
      if (key.length !== 32) throw new Error(`${variable} must be 32 bytes, base64-encoded`);
      return new SecretBox(key);
    }
    if (env.NODE_ENV === 'production') throw new Error(`${variable} is required in production`);
    // Development only: stable per database so restarts can still decrypt.
    const label = variable === 'PUSH_TOKEN_KEY' ? 'splivo-dev-push' : `splivo-dev-${variable}`;
    return new SecretBox(createHash('sha256').update(`${label}:${env.DATABASE_URL ?? ''}`).digest());
  }

  seal(plain: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.key, iv);
    const body = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64url');
  }

  open(sealed: string): string {
    const raw = Buffer.from(sealed, 'base64url');
    const d = createDecipheriv('aes-256-gcm', this.key, raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
  }
}

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
