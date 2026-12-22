/**
 * Split algorithms (BR-15 – BR-19). Pure and deterministic.
 *
 * Every allocation satisfies sum(shares) === total. Equal, percent and shares
 * methods use the largest-remainder method: base = floor(T × w / W), then add one
 * paise to members ordered by descending remainder, ties broken by ascending
 * member ID (plain string order of the UUID).
 */
import { MoneyError } from './paise.js';

export type SplitMethod = 'EQUAL' | 'EXACT' | 'PERCENT' | 'SHARES';

export const ALGORITHM_VERSION = 1;
export const PERCENT_TOTAL_BPS = 10_000n;

export interface SplitInput {
  memberId: string;
  /**
   * EQUAL: ignored (weight 1). EXACT: share in paise. PERCENT: basis points
   * (1% = 100). SHARES: positive integer weight.
   */
  weight: bigint;
}

export interface Allocation {
  memberId: string;
  sharePaise: bigint;
  /** Persisted as expense_shares.input_weight. */
  inputWeight: bigint;
}

export function allocate(total: bigint, method: SplitMethod, inputs: SplitInput[]): Allocation[] {
  if (total <= 0n) throw new MoneyError('AMOUNT_NOT_POSITIVE', 'Total must be positive');
  if (inputs.length === 0) throw new MoneyError('NO_PARTICIPANTS', 'Select at least one participant');
  assertUnique(inputs.map((i) => i.memberId));

  switch (method) {
    case 'EQUAL':
      return largestRemainder(
        total,
        inputs.map((i) => ({ memberId: i.memberId, weight: 1n })),
      );

    case 'EXACT': {
      for (const i of inputs) {
        if (i.weight < 0n) throw new MoneyError('SHARE_NEGATIVE', 'Exact shares cannot be negative');
      }
      const sum = inputs.reduce((s, i) => s + i.weight, 0n);
      if (sum !== total) {
        // BR-16: never rescale. T03: ₹1,000 entered as 500/300/199 → short ₹1.
        throw new MoneyError('EXACT_MISMATCH', `Exact shares total ${sum} paise, expected ${total}`);
      }
      return inputs.map((i) => ({ memberId: i.memberId, sharePaise: i.weight, inputWeight: i.weight }));
    }

    case 'PERCENT': {
      for (const i of inputs) {
        if (i.weight < 0n) throw new MoneyError('PERCENT_NEGATIVE', 'Percentages cannot be negative');
      }
      const sum = inputs.reduce((s, i) => s + i.weight, 0n);
      if (sum !== PERCENT_TOTAL_BPS) {
        // T05: 33.33% × 3 = 99.99% → reject.
        throw new MoneyError('PERCENT_MISMATCH', `Percentages total ${sum} bps, expected 10000`);
      }
      return largestRemainder(total, inputs);
    }

    case 'SHARES': {
      for (const i of inputs) {
        if (i.weight <= 0n) throw new MoneyError('WEIGHT_NOT_POSITIVE', 'Share weights must be positive');
      }
      return largestRemainder(total, inputs);
    }

    default:
      throw new MoneyError('SPLIT_METHOD_INVALID', `Unsupported split method ${String(method)}`);
  }
}

function largestRemainder(total: bigint, inputs: SplitInput[]): Allocation[] {
  const totalWeight = inputs.reduce((s, i) => s + i.weight, 0n);
  if (totalWeight <= 0n) throw new MoneyError('WEIGHT_NOT_POSITIVE', 'Total weight must be positive');

  const rows = inputs.map((i) => {
    const numerator = total * i.weight;
    return {
      memberId: i.memberId,
      inputWeight: i.weight,
      base: numerator / totalWeight,
      remainder: numerator % totalWeight,
    };
  });

  let leftover = total - rows.reduce((s, r) => s + r.base, 0n);
  const order = [...rows]
    .filter((r) => r.inputWeight > 0n) // a 0% member never receives a residual paise
    .sort((a, b) =>
      a.remainder === b.remainder ? compareId(a.memberId, b.memberId) : a.remainder > b.remainder ? -1 : 1,
    );
  const bonus = new Set<string>();
  for (const r of order) {
    if (leftover === 0n) break;
    bonus.add(r.memberId);
    leftover -= 1n;
  }

  return rows.map((r) => ({
    memberId: r.memberId,
    inputWeight: r.inputWeight,
    sharePaise: r.base + (bonus.has(r.memberId) ? 1n : 0n),
  }));
}

export function compareId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function assertUnique(ids: string[]): void {
  if (new Set(ids).size !== ids.length) {
    throw new MoneyError('DUPLICATE_MEMBER', 'Each member may appear only once');
  }
}
