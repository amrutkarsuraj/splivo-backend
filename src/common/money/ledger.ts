/**
 * Ledger math (BR-20 – BR-23, BR-27). Pure functions; the posting service wraps
 * them in a locked transaction. Positive net = member receives; negative = owes.
 */
import { MoneyError } from './paise.js';
import { compareId } from './split.js';

export type NetVector = Map<string, bigint>;

export interface Edge {
  debtorId: string;
  creditorId: string;
  amountPaise: bigint;
}

export interface PayerInput {
  memberId: string;
  paidPaise: bigint;
}

export interface ShareInput {
  memberId: string;
  sharePaise: bigint;
}

/** BR-09/BR-20: validate payers and shares, return member delta = paid − share. */
export function expenseDeltas(total: bigint, payers: PayerInput[], shares: ShareInput[]): NetVector {
  if (payers.length === 0) throw new MoneyError('NO_PAYERS', 'Select at least one payer');
  if (new Set(payers.map((p) => p.memberId)).size !== payers.length) {
    throw new MoneyError('DUPLICATE_MEMBER', 'Each payer may appear only once');
  }
  for (const p of payers) {
    if (p.paidPaise <= 0n) throw new MoneyError('PAYER_NOT_POSITIVE', 'Each payer contribution must be positive');
  }
  const paid = payers.reduce((s, p) => s + p.paidPaise, 0n);
  const shared = shares.reduce((s, x) => s + x.sharePaise, 0n);
  if (paid !== total) throw new MoneyError('PAYER_MISMATCH', `Payers total ${paid} paise, expected ${total}`);
  if (shared !== total) throw new MoneyError('SHARE_MISMATCH', `Shares total ${shared} paise, expected ${total}`);

  const net: NetVector = new Map();
  for (const p of payers) add(net, p.memberId, p.paidPaise);
  for (const s of shares) add(net, s.memberId, -s.sharePaise);
  return dropZeros(net);
}

/** BR-20: confirmed settlement of `amount` from debtor to creditor. */
export function settlementDeltas(debtorId: string, creditorId: string, amount: bigint): NetVector {
  if (amount <= 0n) throw new MoneyError('AMOUNT_NOT_POSITIVE', 'Amount must be positive');
  if (debtorId === creditorId) throw new MoneyError('SAME_PARTY', 'Debtor and receiver must differ');
  return new Map([
    [debtorId, amount],
    [creditorId, -amount],
  ]);
}

/** BR-20: a reversal posts the exact negation. */
export function negate(net: NetVector): NetVector {
  const out: NetVector = new Map();
  for (const [k, v] of net) out.set(k, -v);
  return out;
}

export function sumOf(net: NetVector): bigint {
  let s = 0n;
  for (const v of net.values()) s += v;
  return s;
}

export function assertZeroSum(net: NetVector): void {
  const s = sumOf(net);
  if (s !== 0n) throw new MoneyError('LEDGER_UNBALANCED', `Event sums to ${s} paise`);
}

/** Fold many event vectors into one net vector. */
export function combine(vectors: Iterable<NetVector>): NetVector {
  const out: NetVector = new Map();
  for (const v of vectors) for (const [k, d] of v) add(out, k, d);
  return dropZeros(out);
}

/**
 * BR-22: greedy debtor→creditor matching, largest magnitude first, ties by
 * ascending member ID. Also used to derive per-event edges (BR-23), so every
 * event's edge vector reproduces its deltas exactly.
 */
export function greedyMatch(net: NetVector): Edge[] {
  assertZeroSum(net);
  const debtors = [...net].filter(([, v]) => v < 0n).map(([id, v]) => ({ id, left: -v }));
  const creditors = [...net].filter(([, v]) => v > 0n).map(([id, v]) => ({ id, left: v }));
  const byMagnitude = (a: { id: string; left: bigint }, b: { id: string; left: bigint }) =>
    a.left === b.left ? compareId(a.id, b.id) : a.left > b.left ? -1 : 1;

  const edges: Edge[] = [];
  while (debtors.length && creditors.length) {
    debtors.sort(byMagnitude);
    creditors.sort(byMagnitude);
    const d = debtors[0];
    const c = creditors[0];
    const amt = d.left < c.left ? d.left : c.left;
    edges.push({ debtorId: d.id, creditorId: c.id, amountPaise: amt });
    d.left -= amt;
    c.left -= amt;
    if (d.left === 0n) debtors.shift();
    if (c.left === 0n) creditors.shift();
  }
  return edges;
}

/** Simplified-mode suggestions (BR-22). Derived only; never posted. */
export const suggestTransfers = greedyMatch;

/** Event edge contributions: the inverse direction is used for reversals. */
export function invertEdges(edges: Edge[]): Edge[] {
  return edges.map((e) => ({ debtorId: e.creditorId, creditorId: e.debtorId, amountPaise: e.amountPaise }));
}

/**
 * BR-23 direct mode: accumulate all event edges, offset opposing pairs, then
 * remove cycles deterministically (find the first cycle in stable ID order,
 * subtract its smallest edge, repeat). Preserves every member's net.
 */
export function reduceObligations(eventEdges: Iterable<Edge>): Edge[] {
  // 1. Accumulate directed totals, then offset opposing directions.
  const directed = new Map<string, bigint>();
  const key = (d: string, c: string) => `${d}\u0000${c}`;
  for (const e of eventEdges) {
    directed.set(key(e.debtorId, e.creditorId), (directed.get(key(e.debtorId, e.creditorId)) ?? 0n) + e.amountPaise);
  }
  const graph = new Map<string, Map<string, bigint>>(); // debtor → creditor → amount
  const seen = new Set<string>();
  for (const [k, amt] of directed) {
    if (seen.has(k)) continue;
    const [d, c] = k.split('\u0000');
    const back = directed.get(key(c, d)) ?? 0n;
    seen.add(k).add(key(c, d));
    const residual = amt - back;
    if (residual > 0n) setEdge(graph, d, c, residual);
    else if (residual < 0n) setEdge(graph, c, d, -residual);
  }

  // 2. Cycle removal.
  for (;;) {
    const cycle = findCycle(graph);
    if (!cycle) break;
    let min = -1n;
    for (let i = 0; i < cycle.length; i++) {
      const amt = graph.get(cycle[i])!.get(cycle[(i + 1) % cycle.length])!;
      if (min < 0n || amt < min) min = amt;
    }
    for (let i = 0; i < cycle.length; i++) {
      const d = cycle[i];
      const c = cycle[(i + 1) % cycle.length];
      const left = graph.get(d)!.get(c)! - min;
      if (left === 0n) graph.get(d)!.delete(c);
      else graph.get(d)!.set(c, left);
    }
  }

  const out: Edge[] = [];
  for (const d of [...graph.keys()].sort(compareId)) {
    for (const c of [...graph.get(d)!.keys()].sort(compareId)) {
      out.push({ debtorId: d, creditorId: c, amountPaise: graph.get(d)!.get(c)! });
    }
  }
  return out;
}

/** Net vector implied by a set of edges (creditor +, debtor −). */
export function netFromEdges(edges: Iterable<Edge>): NetVector {
  const net: NetVector = new Map();
  for (const e of edges) {
    add(net, e.creditorId, e.amountPaise);
    add(net, e.debtorId, -e.amountPaise);
  }
  return dropZeros(net);
}

export interface PendingClaim {
  id: string;
  debtorId: string;
  creditorId: string;
  amountPaise: bigint;
}

/**
 * BR-27 simplified mode: simulate pending claims (in creation/ID order, as
 * given) on the confirmed net vector. Returns the residual vector; throws if a
 * claim does not fit, which callers map to a 422 / needs-review decision.
 */
export function applyReservations(confirmed: NetVector, pending: PendingClaim[]): NetVector {
  const residual: NetVector = new Map(confirmed);
  for (const p of pending) {
    if (!fitsReservation(residual, p)) {
      throw new MoneyError('CLAIM_EXCEEDS_AVAILABLE', `Claim ${p.id} exceeds available obligation`);
    }
    add(residual, p.debtorId, p.amountPaise);
    add(residual, p.creditorId, -p.amountPaise);
  }
  return residual;
}

/** Largest amount debtor may still claim to creditor in simplified mode. */
export function availableToClaim(residual: NetVector, debtorId: string, creditorId: string): bigint {
  const d = residual.get(debtorId) ?? 0n;
  const c = residual.get(creditorId) ?? 0n;
  if (d >= 0n || c <= 0n) return 0n;
  return -d < c ? -d : c;
}

export function fitsReservation(residual: NetVector, claim: PendingClaim): boolean {
  return claim.amountPaise > 0n && claim.amountPaise <= availableToClaim(residual, claim.debtorId, claim.creditorId);
}

export type SettlementMode = 'SIMPLIFIED' | 'DIRECT';

export interface ReservationState {
  mode: SettlementMode;
  /** Confirmed net minus pending reservations (simplified mode). */
  residualNet: NetVector;
  /** Obligation edges minus pending reservations, keyed `debtor>creditor` (direct mode). */
  residualEdges: Map<string, bigint>;
}

export interface ReservationOutcome extends ReservationState {
  accepted: PendingClaim[];
  /** Claims that no longer fit (BR-30): they move to needs-review, never shrink. */
  rejected: PendingClaim[];
}

const edgeKey = (d: string, c: string) => `${d}>${c}`;

/**
 * BR-27/BR-28: apply pending claims in the given (creation) order. Simplified
 * mode reserves against confirmed nets; direct mode against the displayed
 * obligation edge D→C only. A claim that does not fit is skipped whole.
 */
export function reserveClaims(
  mode: SettlementMode,
  confirmed: NetVector,
  edges: Edge[],
  pending: PendingClaim[],
): ReservationOutcome {
  const state: ReservationState = {
    mode,
    residualNet: new Map(confirmed),
    residualEdges: new Map(edges.map((e) => [edgeKey(e.debtorId, e.creditorId), e.amountPaise])),
  };
  const accepted: PendingClaim[] = [];
  const rejected: PendingClaim[] = [];
  for (const p of pending) {
    if (p.amountPaise <= 0n || p.amountPaise > claimable(state, p.debtorId, p.creditorId)) {
      rejected.push(p);
      continue;
    }
    accepted.push(p);
    if (mode === 'SIMPLIFIED') {
      add(state.residualNet, p.debtorId, p.amountPaise);
      add(state.residualNet, p.creditorId, -p.amountPaise);
    } else {
      const k = edgeKey(p.debtorId, p.creditorId);
      state.residualEdges.set(k, state.residualEdges.get(k)! - p.amountPaise);
    }
  }
  return { ...state, accepted, rejected };
}

/** BR-24/M25: the most `debtorId` may claim to have paid `creditorId` right now. */
export function claimable(state: ReservationState, debtorId: string, creditorId: string): bigint {
  if (debtorId === creditorId) return 0n;
  if (state.mode === 'SIMPLIFIED') return availableToClaim(state.residualNet, debtorId, creditorId);
  const left = state.residualEdges.get(edgeKey(debtorId, creditorId)) ?? 0n;
  return left > 0n ? left : 0n;
}

/** Confirmed amount owed before any reservation (shown as "outstanding"). */
export function outstanding(mode: SettlementMode, confirmed: NetVector, edges: Edge[], debtorId: string, creditorId: string): bigint {
  if (mode === 'SIMPLIFIED') return availableToClaim(confirmed, debtorId, creditorId);
  return edges.find((e) => e.debtorId === debtorId && e.creditorId === creditorId)?.amountPaise ?? 0n;
}

// ───────── internals ─────────

function add(net: NetVector, id: string, delta: bigint): void {
  net.set(id, (net.get(id) ?? 0n) + delta);
}

function dropZeros(net: NetVector): NetVector {
  for (const [k, v] of net) if (v === 0n) net.delete(k);
  return net;
}

function setEdge(graph: Map<string, Map<string, bigint>>, d: string, c: string, amt: bigint): void {
  if (!graph.has(d)) graph.set(d, new Map());
  graph.get(d)!.set(c, amt);
}

/** First directed cycle found by DFS from nodes in ascending ID order. */
function findCycle(graph: Map<string, Map<string, bigint>>): string[] | null {
  const state = new Map<string, 1 | 2>(); // 1 = on stack, 2 = done
  const stack: string[] = [];

  const visit = (node: string): string[] | null => {
    state.set(node, 1);
    stack.push(node);
    const next = graph.get(node);
    if (next) {
      for (const c of [...next.keys()].sort(compareId)) {
        const s = state.get(c);
        if (s === 1) return stack.slice(stack.indexOf(c));
        if (s === undefined) {
          const found = visit(c);
          if (found) return found;
        }
      }
    }
    stack.pop();
    state.set(node, 2);
    return null;
  };

  for (const start of [...graph.keys()].sort(compareId)) {
    if (state.get(start) === undefined) {
      const found = visit(start);
      if (found) return found;
    }
  }
  return null;
}
