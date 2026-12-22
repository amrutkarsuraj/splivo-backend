import { MoneyError, parseExpenseAmount } from '../../common/money/paise.js';
import { ALGORITHM_VERSION, allocate, type Allocation, type SplitMethod } from '../../common/money/split.js';
import { expenseDeltas, type NetVector } from '../../common/money/ledger.js';
import { Errors } from '../../common/http/errors.js';
import type { ExpenseInputDto } from './expenses.dto.js';

export interface CalculatedExpense {
  title: string;
  notes: string | null;
  amount: bigint;
  expenseDate: Date;
  splitMethod: SplitMethod;
  algorithmVersion: number;
  payers: { memberId: string; paidPaise: bigint }[];
  shares: Allocation[];
  deltas: NetVector;
}

/**
 * Pure validation + calculation of an expense (BR-07 – BR-19). Membership and
 * category checks happen in the service; this only checks the numbers.
 * MoneyError becomes 422 with the same code, so the client can show it.
 */
export function calculateExpense(dto: ExpenseInputDto, todayLocal: string): CalculatedExpense {
  try {
    const title = dto.title.trim();
    if (!title) throw new MoneyError('TITLE_REQUIRED', 'Enter a description');
    const amount = parseExpenseAmount(dto.amountPaise);
    const expenseDate = parseLocalDate(dto.expenseDate);
    if (dto.expenseDate > todayLocal) throw new MoneyError('DATE_IN_FUTURE', 'The expense date cannot be in the future');

    const payers = dto.payers.map((p) => ({ memberId: p.membershipId, paidPaise: BigInt(p.paidPaise) }));
    const shares = allocate(
      amount,
      dto.splitMethod,
      dto.participants.map((p) => ({
        memberId: p.membershipId,
        weight: dto.splitMethod === 'EQUAL' ? 1n : BigInt(p.weight ?? 'x'),
      })),
    );
    const deltas = expenseDeltas(amount, payers, shares);
    return {
      title,
      notes: dto.notes?.trim() || null,
      amount,
      expenseDate,
      splitMethod: dto.splitMethod,
      algorithmVersion: ALGORITHM_VERSION,
      payers,
      shares,
      deltas,
    };
  } catch (e) {
    if (e instanceof MoneyError) throw Errors.rule(e.code, e.message);
    if (e instanceof SyntaxError) throw Errors.rule('WEIGHT_REQUIRED', 'Enter a value for every participant');
    throw e;
  }
}

function parseLocalDate(s: string): Date {
  const d = new Date(`${s}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s || s < '2000-01-01') {
    throw new MoneyError('DATE_INVALID', 'Enter a valid date');
  }
  return d;
}

/** Today's calendar date in an IANA timezone, as YYYY-MM-DD. */
export function todayIn(timezone: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(new Date());
  } catch {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
  }
}
