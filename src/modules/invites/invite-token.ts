import { createHash, randomBytes } from 'node:crypto';

/** 256-bit opaque secret; only its SHA-256 is stored (DB design: no raw token). */
export function newInviteToken(): { token: string; tokenHash: string } {
  const token = randomBytes(32).toString('base64url');
  return { token, tokenHash: hashInviteToken(token) };
}

export function hashInviteToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Accepts a bare token or a link ending in /i/<token> or ?token=<token>. */
export function extractToken(input: string): string {
  const trimmed = input.trim();
  const fromQuery = /[?&]token=([A-Za-z0-9_-]+)/.exec(trimmed)?.[1];
  if (fromQuery) return fromQuery;
  const fromPath = /\/i\/([A-Za-z0-9_-]+)\/?$/.exec(trimmed)?.[1];
  return fromPath ?? trimmed;
}
