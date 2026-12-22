import { describe, expect, it } from 'vitest';
import {
  base32Decode,
  base32Encode,
  DUMMY_HASH,
  hashPassword,
  hashRecovery,
  maskEmail,
  newRecoveryCodes,
  passwordProblem,
  totpCode,
  verifyPassword,
  verifyTotp,
} from './staff-crypto.js';

const SECRET = base32Encode(Buffer.from('12345678901234567890'));

describe('staff credentials (A01)', () => {
  it('TOTP matches the RFC 6238 SHA-1 test vectors', () => {
    expect(SECRET).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect(base32Decode(SECRET).toString()).toBe('12345678901234567890');
    // RFC 6238 Appendix B, 8 digits.
    expect(totpCode(SECRET, Math.floor(59 / 30), 8)).toBe('94287082');
    expect(totpCode(SECRET, Math.floor(1111111109 / 30), 8)).toBe('07081804');
    expect(totpCode(SECRET, Math.floor(1234567890 / 30), 8)).toBe('89005924');
    expect(totpCode(SECRET, Math.floor(20000000000 / 30), 8)).toBe('65353130');
  });

  it('accepts one step of clock drift but never replays a used step', () => {
    const now = new Date(1_800_000_000_000);
    const step = Math.floor(now.getTime() / 30_000);
    expect(verifyTotp(SECRET, totpCode(SECRET, step), now, null)).toBe(step);
    expect(verifyTotp(SECRET, totpCode(SECRET, step - 1), now, null)).toBe(step - 1);
    expect(verifyTotp(SECRET, totpCode(SECRET, step + 1), now, null)).toBe(step + 1);
    expect(verifyTotp(SECRET, totpCode(SECRET, step - 2), now, null)).toBeNull();
    expect(verifyTotp(SECRET, totpCode(SECRET, step), now, BigInt(step))).toBeNull();
    expect(verifyTotp(SECRET, 'abcdef', now, null)).toBeNull();
  });

  it('hashes passwords with a fresh salt and verifies them', async () => {
    const h = await hashPassword('correct horse battery');
    expect(h).toMatch(/^scrypt\$32768\$8\$1\$/);
    expect(h).not.toBe(await hashPassword('correct horse battery'));
    expect(await verifyPassword('correct horse battery', h)).toBe(true);
    expect(await verifyPassword('wrong horse battery', h)).toBe(false);
    expect(await verifyPassword('anything at all', DUMMY_HASH)).toBe(false);
    expect(passwordProblem('short')).not.toBeNull();
    expect(passwordProblem('aaaaaaaaaaaaaaa')).not.toBeNull();
    expect(passwordProblem('a long enough phrase')).toBeNull();
  });

  it('recovery codes are unique, hashed, and forgiving about case and dashes', () => {
    const codes = newRecoveryCodes();
    expect(new Set(codes).size).toBe(8);
    expect(codes[0]).toMatch(/^[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{2}$/);
    expect(hashRecovery(codes[0].toLowerCase().replace(/-/g, ' '))).toBe(hashRecovery(codes[0]));
    expect(maskEmail('asha@example.com')).toBe('a***@example.com');
    expect(maskEmail(null)).toBeNull();
  });
});
