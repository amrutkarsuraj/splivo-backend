import { createHash, createHmac, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';

/**
 * Staff credentials (A01) with node:crypto only: scrypt passwords, RFC 6238
 * TOTP, one-time recovery codes and opaque session tokens. Nothing here is
 * stored in plain text except what the staff member types.
 */

interface ScryptParams {
  N: number;
  r: number;
  p: number;
  maxmem: number;
}

function scrypt(password: string, salt: Buffer, keylen: number, params: ScryptParams): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scryptCb(password, salt, keylen, params, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

// scrypt N=2^15, r=8, p=1 (OWASP minimum), 32-byte key. Stored as scrypt$N$r$p$salt$hash.
const N = 32768;
const R = 8;
const P = 1;
const params = (n: number, r: number, p: number): ScryptParams => ({ N: n, r, p, maxmem: 256 * n * r });

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, 32, params(N, R, P));
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [alg, n, r, p, salt, hash] = stored.split('$');
  if (alg !== 'scrypt' || !salt || !hash) return false;
  const want = Buffer.from(hash, 'base64url');
  const got = await scrypt(password, Buffer.from(salt, 'base64url'), want.length, params(Number(n), Number(r), Number(p)));
  return got.length === want.length && timingSafeEqual(got, want);
}

/** Checked when the email is unknown, so the response time does not reveal which emails exist. */
export const DUMMY_HASH = `scrypt$${N}$${R}$${P}$${'A'.repeat(22)}$${'A'.repeat(43)}`;

export const PASSWORD_MIN = 12;

export function passwordProblem(pw: string): string | null {
  if (pw.length < PASSWORD_MIN) return `Use at least ${PASSWORD_MIN} characters`;
  if (pw.length > 200) return 'That password is too long';
  if (new Set(pw).size < 6) return 'Use a less repetitive password';
  return null;
}

// ---- TOTP (RFC 6238: SHA-1, 30-second steps, 6 digits) ----

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(s: string): Buffer {
  const clean = s.toUpperCase().replace(/=+$/, '').replace(/\s/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error('Invalid base32');
    value = ((value << 5) | i) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export const newTotpSecret = () => base32Encode(randomBytes(20));
export const totpStep = (now: Date) => Math.floor(now.getTime() / 30_000);

export function totpCode(secretB32: string, step: number, digits = 6): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', base32Decode(secretB32)).update(msg).digest();
  const o = h[h.length - 1] & 0xf;
  const bin = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(bin % 10 ** digits).padStart(digits, '0');
}

/**
 * Accepts the current step ±1 for clock drift, but never a step at or before
 * the last one used, so a code cannot be replayed. Returns the matched step.
 */
export function verifyTotp(secretB32: string, code: string, now: Date, lastStep: bigint | null): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const cur = totpStep(now);
  for (const s of [cur - 1, cur, cur + 1]) {
    if (lastStep !== null && BigInt(s) <= lastStep) continue;
    if (timingSafeEqual(Buffer.from(totpCode(secretB32, s)), Buffer.from(code))) return s;
  }
  return null;
}

export function otpauthUrl(secretB32: string, email: string): string {
  const issuer = 'Splivo staff';
  const label = encodeURIComponent(`${issuer}:${email}`);
  return `otpauth://totp/${label}?secret=${secretB32}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

// ---- recovery codes and session tokens ----

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export const RECOVERY_CODE_COUNT = 8;

/** Single-use codes like "K7QD-M2XP-9H"; only their hashes are stored. */
export function newRecoveryCodes(count = RECOVERY_CODE_COUNT): string[] {
  return Array.from({ length: count }, () => {
    const raw = base32Encode(randomBytes(7)).slice(0, 10);
    return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 10)}`;
  });
}
export const normalizeRecovery = (code: string) => code.toUpperCase().replace(/[^A-Z2-7]/g, '');
export const hashRecovery = (code: string) => sha256(`recovery:${normalizeRecovery(code)}`);

export const newSessionToken = () => randomBytes(32).toString('base64url');
export const hashSessionToken = (t: string) => sha256(`staff-session:${t}`);

/** Handed out once when a staff account is created or reset; must be changed on first sign-in. */
export const newTemporaryPassword = () => randomBytes(15).toString('base64url');

/** a***@example.com: enough to recognise, not to harvest (A03). */
export function maskEmail(email: string | null | undefined): string | null {
  if (!email) return null;
  const at = email.lastIndexOf('@');
  if (at < 1) return '***';
  return `${email[0]}***${email.slice(at)}`;
}
