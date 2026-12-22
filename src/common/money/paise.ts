/**
 * Money helpers. All amounts are whole paise as BigInt. The API carries them as
 * decimal integer strings ("120000" = ₹1,200.00). Never use floating point.
 */

/** Proposed BR-07 maximum: ₹10,00,000 per expense. */
export const MAX_EXPENSE_PAISE = 100_000_000n;

const INTEGER_RE = /^(0|[1-9][0-9]{0,17})$/;

/** Parse an API amountPaise string. Rejects signs, decimals, exponents and leading zeros. */
export function parsePaise(value: unknown): bigint {
  if (typeof value !== 'string' || !INTEGER_RE.test(value)) {
    throw new MoneyError('AMOUNT_INVALID', 'amountPaise must be a non-negative integer string');
  }
  return BigInt(value);
}

/** Parse a positive amount within the per-expense maximum (BR-07). */
export function parseExpenseAmount(value: unknown): bigint {
  const paise = parsePaise(value);
  if (paise <= 0n) throw new MoneyError('AMOUNT_NOT_POSITIVE', 'Amount must be greater than zero');
  if (paise > MAX_EXPENSE_PAISE) throw new MoneyError('AMOUNT_TOO_LARGE', 'Amount exceeds ₹10,00,000');
  return paise;
}

/** Decimal INR for CSV exports: 333334n → "3333.34", -5n → "-0.05". */
export function toRupeeString(paise: bigint): string {
  const sign = paise < 0n ? '-' : '';
  const abs = paise < 0n ? -paise : paise;
  const rupees = abs / 100n;
  const rem = (abs % 100n).toString().padStart(2, '0');
  return `${sign}${rupees}.${rem}`;
}

export class MoneyError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'MoneyError';
  }
}
