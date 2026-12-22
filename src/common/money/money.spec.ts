/**
 * Fixtures from Business Rules v2 (§3–§7, QA matrix T01–T19) and the Database
 * Design synthetic settlement example. Member IDs sort as a < b < c < d.
 */
import { MoneyError, parseExpenseAmount, parsePaise, toRupeeString } from './paise.js';
import { allocate } from './split.js';
import {
  applyReservations,
  availableToClaim,
  claimable,
  combine,
  expenseDeltas,
  greedyMatch,
  invertEdges,
  negate,
  netFromEdges,
  outstanding,
  reduceObligations,
  reserveClaims,
  settlementDeltas,
  suggestTransfers,
  sumOf,
} from './ledger.js';

const rs = (r: number) => BigInt(Math.round(r * 100)); // ₹ → paise (test-only helper)
const shares = (a: { memberId: string; sharePaise: bigint }[]) => a.map((x) => x.sharePaise);
const ids = (...m: string[]) => m.map((memberId) => ({ memberId, weight: 1n }));
const obj = (m: Map<string, bigint>) => Object.fromEntries(m);

function errCode(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return e instanceof MoneyError ? e.code : 'OTHER';
  }
  return undefined;
}

describe('split algorithms', () => {
  it('T01 equal ₹100 / 3 → 33.34, 33.33, 33.33', () => {
    expect(shares(allocate(rs(100), 'EQUAL', ids('a', 'b', 'c')))).toEqual([3334n, 3333n, 3333n]);
  });

  it('T01 residual paise goes to earliest stable ID regardless of input order', () => {
    const out = allocate(rs(100), 'EQUAL', ids('c', 'a', 'b'));
    expect(out.find((x) => x.memberId === 'a')!.sharePaise).toBe(3334n);
  });

  it('T02 tiny ₹0.01 / 3 → 0.01, 0, 0', () => {
    expect(shares(allocate(1n, 'EQUAL', ids('a', 'b', 'c')))).toEqual([1n, 0n, 0n]);
  });

  it('BR-15 equal ₹1,200 / 3 → 400 each', () => {
    expect(shares(allocate(rs(1200), 'EQUAL', ids('a', 'b', 'c')))).toEqual([40000n, 40000n, 40000n]);
  });

  it('BR-16 exact ₹1,000 as 500/300/200', () => {
    const out = allocate(rs(1000), 'EXACT', [
      { memberId: 'a', weight: rs(500) },
      { memberId: 'b', weight: rs(300) },
      { memberId: 'c', weight: rs(200) },
    ]);
    expect(shares(out)).toEqual([50000n, 30000n, 20000n]);
  });

  it('T03 exact 500/300/199 on ₹1,000 is rejected (short ₹1)', () => {
    expect(
      errCode(() =>
        allocate(rs(1000), 'EXACT', [
          { memberId: 'a', weight: rs(500) },
          { memberId: 'b', weight: rs(300) },
          { memberId: 'c', weight: rs(199) },
        ]),
      ),
    ).toBe('EXACT_MISMATCH');
  });

  it('T04 percent ₹2,000 at 50/30/20 → 1,000/600/400', () => {
    const out = allocate(rs(2000), 'PERCENT', [
      { memberId: 'a', weight: 5000n },
      { memberId: 'b', weight: 3000n },
      { memberId: 'c', weight: 2000n },
    ]);
    expect(shares(out)).toEqual([100000n, 60000n, 40000n]);
  });

  it('T05 33.33% × 3 (99.99%) is rejected', () => {
    expect(errCode(() => allocate(rs(100), 'PERCENT', ['a', 'b', 'c'].map((memberId) => ({ memberId, weight: 3333n })))))
      .toBe('PERCENT_MISMATCH');
  });

  it('T06 shares ₹1,200 at 2:1:1 → 600/300/300', () => {
    const out = allocate(rs(1200), 'SHARES', [
      { memberId: 'a', weight: 2n },
      { memberId: 'b', weight: 1n },
      { memberId: 'c', weight: 1n },
    ]);
    expect(shares(out)).toEqual([60000n, 30000n, 30000n]);
  });

  it('a 0% member never receives a residual paise', () => {
    const out = allocate(1n, 'PERCENT', [
      { memberId: 'a', weight: 0n },
      { memberId: 'b', weight: 5000n },
      { memberId: 'c', weight: 5000n },
    ]);
    expect(shares(out)).toEqual([0n, 1n, 0n]);
  });

  it('rejects duplicates, empty selection and non-positive weights', () => {
    expect(errCode(() => allocate(100n, 'EQUAL', ids('a', 'a')))).toBe('DUPLICATE_MEMBER');
    expect(errCode(() => allocate(100n, 'EQUAL', []))).toBe('NO_PARTICIPANTS');
    expect(errCode(() => allocate(100n, 'SHARES', [{ memberId: 'a', weight: 0n }]))).toBe('WEIGHT_NOT_POSITIVE');
  });

  it('property: every method sums exactly to the total', () => {
    let seed = 42;
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n);
    for (let i = 0; i < 500; i++) {
      const total = BigInt(1 + rnd(100_000_000));
      const n = 1 + rnd(12);
      const members = Array.from({ length: n }, (_, k) => `m${String(k).padStart(2, '0')}`);
      const w = members.map((memberId) => ({ memberId, weight: BigInt(1 + rnd(50)) }));
      for (const out of [allocate(total, 'EQUAL', w), allocate(total, 'SHARES', w)]) {
        expect(out.reduce((s, x) => s + x.sharePaise, 0n)).toBe(total);
      }
    }
  });
});

describe('ledger deltas', () => {
  it('Example A: Suraj pays ₹2,400 for four', () => {
    const s = allocate(rs(2400), 'EQUAL', ids('a', 'b', 'c', 'd'));
    const net = expenseDeltas(rs(2400), [{ memberId: 'a', paidPaise: rs(2400) }], s);
    expect(obj(net)).toEqual({ a: rs(1800), b: -rs(600), c: -rs(600), d: -rs(600) });
    expect(sumOf(net)).toBe(0n);
  });

  it('T07 multi-payer 900/300, three shares of 400 → +500/−100/−400', () => {
    const s = allocate(rs(1200), 'EQUAL', ids('a', 'b', 'c'));
    const net = expenseDeltas(rs(1200), [
      { memberId: 'a', paidPaise: rs(900) },
      { memberId: 'b', paidPaise: rs(300) },
    ], s);
    expect(obj(net)).toEqual({ a: rs(500), b: -rs(100), c: -rs(400) });
  });

  it('T08 excluded payer: A pays 900 for B and C → +900/−450/−450', () => {
    const s = allocate(rs(900), 'EQUAL', ids('b', 'c'));
    const net = expenseDeltas(rs(900), [{ memberId: 'a', paidPaise: rs(900) }], s);
    expect(obj(net)).toEqual({ a: rs(900), b: -rs(450), c: -rs(450) });
  });

  it('Example C: sole payer and sole beneficiary nets to zero', () => {
    const net = expenseDeltas(rs(900), [{ memberId: 'a', paidPaise: rs(900) }], [{ memberId: 'a', sharePaise: rs(900) }]);
    expect(net.size).toBe(0);
  });

  it('rejects payer totals that do not match', () => {
    expect(errCode(() => expenseDeltas(100n, [{ memberId: 'a', paidPaise: 99n }], [{ memberId: 'a', sharePaise: 100n }])))
      .toBe('PAYER_MISMATCH');
  });

  it('T09 invalid amounts are rejected', () => {
    for (const bad of ['0', '-100', '1.001', '100.5', '1e3', '0100', '', undefined]) {
      expect(() => parseExpenseAmount(bad)).toThrow(MoneyError);
    }
    expect(errCode(() => parseExpenseAmount('100000001'))).toBe('AMOUNT_TOO_LARGE');
    expect(parsePaise('120000')).toBe(120000n);
  });

  it('formats rupees for export', () => {
    expect(toRupeeString(333334n)).toBe('3333.34');
    expect(toRupeeString(-5n)).toBe('-0.05');
  });

  it('Example E: sequential expenses then settlement; spend unaffected', () => {
    const e1 = expenseDeltas(rs(1000), [{ memberId: 'a', paidPaise: rs(1000) }], allocate(rs(1000), 'EQUAL', ids('a', 'b')));
    const e2 = expenseDeltas(rs(600), [{ memberId: 'b', paidPaise: rs(600) }], allocate(rs(600), 'EQUAL', ids('a', 'b')));
    expect(obj(combine([e1, e2]))).toEqual({ a: rs(200), b: -rs(200) });
    expect(combine([e1, e2, settlementDeltas('b', 'a', rs(200))]).size).toBe(0);
  });

  it('T16 correction after settlement: settled ₹1,000 bill changed to ₹800', () => {
    const original = expenseDeltas(rs(1000), [{ memberId: 'a', paidPaise: rs(1000) }], allocate(rs(1000), 'EQUAL', ids('a', 'b')));
    const settle = settlementDeltas('b', 'a', rs(500));
    const corrected = expenseDeltas(rs(800), [{ memberId: 'a', paidPaise: rs(800) }], allocate(rs(800), 'EQUAL', ids('a', 'b')));
    const net = combine([original, settle, negate(original), corrected]);
    expect(obj(net)).toEqual({ a: -rs(100), b: rs(100) });
  });

  it('T18 scope isolation: separate scopes are never netted', () => {
    const groupA = new Map([['me', rs(200)], ['x', -rs(200)]]);
    const groupB = new Map([['me', -rs(200)], ['y', rs(200)]]);
    // Dashboard sums per scope; owed 200, owe 200, no automatic transfer.
    const owed = [groupA, groupB].reduce((s, g) => s + ((g.get('me') ?? 0n) > 0n ? g.get('me')! : 0n), 0n);
    const owe = [groupA, groupB].reduce((s, g) => s + ((g.get('me') ?? 0n) < 0n ? -g.get('me')! : 0n), 0n);
    expect([owed, owe, owed - owe]).toEqual([rs(200), rs(200), 0n]);
  });
});

describe('simplification and direct mode', () => {
  it('T17 B→A 500, C→B 500 simplifies to one transfer C→A 500', () => {
    const net = netFromEdges([
      { debtorId: 'b', creditorId: 'a', amountPaise: rs(500) },
      { debtorId: 'c', creditorId: 'b', amountPaise: rs(500) },
    ]);
    expect(suggestTransfers(net)).toEqual([{ debtorId: 'c', creditorId: 'a', amountPaise: rs(500) }]);
  });

  it('greedy suggestions use at most n−1 transfers and preserve net', () => {
    const net = new Map([['a', 700n], ['b', 300n], ['c', -400n], ['d', -600n]]);
    const t = greedyMatch(net);
    expect(t.length).toBeLessThanOrEqual(3);
    expect(obj(netFromEdges(t))).toEqual(obj(net));
  });

  it('DB design fixture: direct-mode settlement cancels the C→A edge only', () => {
    const exp = expenseDeltas(rs(1200), [
      { memberId: 'a', paidPaise: rs(900) },
      { memberId: 'b', paidPaise: rs(300) },
    ], allocate(rs(1200), 'EQUAL', ids('a', 'b', 'c')));
    const expEdges = greedyMatch(exp);
    expect(expEdges).toEqual([
      { debtorId: 'c', creditorId: 'a', amountPaise: 40000n },
      { debtorId: 'b', creditorId: 'a', amountPaise: 10000n },
    ]);
    // Confirmed settlement C→A 400: its deltas (C +400, A −400) yield edge A→C 400.
    const settleEdges = greedyMatch(settlementDeltas('c', 'a', rs(400)));
    expect(settleEdges).toEqual([{ debtorId: 'a', creditorId: 'c', amountPaise: 40000n }]);
    expect(reduceObligations([...expEdges, ...settleEdges])).toEqual([
      { debtorId: 'b', creditorId: 'a', amountPaise: 10000n },
    ]);
  });

  it('BR-23 removes a cycle and keeps chains', () => {
    const cycle = reduceObligations([
      { debtorId: 'a', creditorId: 'b', amountPaise: 300n },
      { debtorId: 'b', creditorId: 'c', amountPaise: 500n },
      { debtorId: 'c', creditorId: 'a', amountPaise: 300n },
    ]);
    expect(cycle).toEqual([{ debtorId: 'b', creditorId: 'c', amountPaise: 200n }]);

    const chain = [
      { debtorId: 'b', creditorId: 'a', amountPaise: 500n },
      { debtorId: 'c', creditorId: 'b', amountPaise: 500n },
    ];
    expect(reduceObligations(chain)).toEqual(chain);
  });

  it('reversal edges are the inverse of the original event edges', () => {
    const e = greedyMatch(settlementDeltas('c', 'a', 400n));
    expect(reduceObligations([...e, ...invertEdges(e)])).toEqual([]);
  });

  it('settlement edge closes the T17 chain in direct mode', () => {
    const edges = [
      { debtorId: 'b', creditorId: 'a', amountPaise: 500n },
      { debtorId: 'c', creditorId: 'b', amountPaise: 500n },
      { debtorId: 'a', creditorId: 'c', amountPaise: 500n }, // C paid A, confirmed
    ];
    expect(reduceObligations(edges)).toEqual([]);
  });
});

describe('pending reservations (BR-27)', () => {
  const confirmed = new Map([['a', rs(1000)], ['b', -rs(1000)]]);

  it('T10/T11 pending ₹400 leaves confirmed ₹1,000 and ₹600 available', () => {
    const residual = applyReservations(confirmed, [{ id: 'p1', debtorId: 'b', creditorId: 'a', amountPaise: rs(400) }]);
    expect(confirmed.get('b')).toBe(-rs(1000));
    expect(availableToClaim(residual, 'b', 'a')).toBe(rs(600));
  });

  it('T12 claim ₹601 when ₹600 available is rejected', () => {
    expect(errCode(() => applyReservations(confirmed, [
      { id: 'p1', debtorId: 'b', creditorId: 'a', amountPaise: rs(400) },
      { id: 'p2', debtorId: 'b', creditorId: 'a', amountPaise: rs(601) },
    ]))).toBe('CLAIM_EXCEEDS_AVAILABLE');
  });

  it('T19 two concurrent ₹700 claims on ₹1,000: only the first fits', () => {
    const first = applyReservations(confirmed, [{ id: 'p1', debtorId: 'b', creditorId: 'a', amountPaise: rs(700) }]);
    expect(availableToClaim(first, 'b', 'a')).toBe(rs(300));
  });

  it('a creditor cannot be claimed against by a non-debtor', () => {
    expect(availableToClaim(confirmed, 'a', 'b')).toBe(0n);
  });
});

describe('claim reservations by mode (BR-27, BR-28, BR-30)', () => {
  const claim = (id: string, debtorId: string, creditorId: string, r: number) => ({ id, debtorId, creditorId, amountPaise: rs(r) });

  it('T19 simplified: two ₹700 claims on ₹1,000, the first is kept and the second rejected', () => {
    const confirmed = new Map([['a', rs(1000)], ['b', -rs(1000)]]);
    const out = reserveClaims('SIMPLIFIED', confirmed, [], [claim('p1', 'b', 'a', 700), claim('p2', 'b', 'a', 700)]);
    expect(out.accepted.map((c) => c.id)).toEqual(['p1']);
    expect(out.rejected.map((c) => c.id)).toEqual(['p2']);
    expect(claimable(out, 'b', 'a')).toBe(rs(300));
    expect(outstanding('SIMPLIFIED', confirmed, [], 'b', 'a')).toBe(rs(1000));
  });

  it('simplified mode lets a debtor pay any creditor, up to the smaller side', () => {
    // A +500, B −100, C −400 (screens example): C may pay A up to ₹400, B up to ₹100.
    const confirmed = new Map([['a', rs(500)], ['b', -rs(100)], ['c', -rs(400)]]);
    const s = reserveClaims('SIMPLIFIED', confirmed, [], []);
    expect(claimable(s, 'c', 'a')).toBe(rs(400));
    expect(claimable(s, 'b', 'a')).toBe(rs(100));
    expect(claimable(s, 'c', 'b')).toBe(0n);
  });

  it('BR-28 direct mode reserves per edge only', () => {
    // Chain A→B ₹300, B→C ₹300 stays as two edges in direct mode.
    const edges = [
      { debtorId: 'a', creditorId: 'b', amountPaise: rs(300) },
      { debtorId: 'b', creditorId: 'c', amountPaise: rs(300) },
    ];
    const s = reserveClaims('DIRECT', new Map([['a', -rs(300)], ['c', rs(300)]]), edges, [claim('p1', 'b', 'c', 100)]);
    expect(s.accepted).toHaveLength(1);
    expect(claimable(s, 'b', 'c')).toBe(rs(200));
    expect(claimable(s, 'a', 'c')).toBe(0n);
    expect(outstanding('DIRECT', new Map(), edges, 'a', 'b')).toBe(rs(300));
  });

  it('T20 a correction that shrinks the debt rejects the claim whole, never reducing it', () => {
    const after = new Map([['a', rs(300)], ['b', -rs(300)]]);
    const out = reserveClaims('SIMPLIFIED', after, [], [claim('p1', 'b', 'a', 400)]);
    expect(out.rejected.map((c) => c.amountPaise)).toEqual([rs(400)]);
    expect(claimable(out, 'b', 'a')).toBe(rs(300));
  });
});
