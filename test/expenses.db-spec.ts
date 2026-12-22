/**
 * Step 3: ledger command service and expense API, over HTTP against a real
 * PostgreSQL engine. Covers BR-07 – BR-23, BR-32 – BR-34 and T07 – T09, T16,
 * T23, T31, plus the DB design synthetic settlement fixture.
 */
import type { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { PrismaService } from '../src/common/prisma/prisma.service.js';
import { bumpScope, lockScope } from '../src/common/scope/scope.helpers.js';
import { settlementDeltas } from '../src/common/money/ledger.js';
import { LedgerService } from '../src/modules/ledger/ledger.service.js';
import { createTestApp, makeUser } from './db/harness.js';

type User = Awaited<ReturnType<typeof makeUser>>;
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe('expenses and ledger (HTTP + DB)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let food: string, rent: string, salary: string;

  const as = (u: User) => {
    const http = request(app.getHttpServer());
    const auth = (r: request.Test) => r.set('Authorization', `Bearer ${u.token}`);
    return {
      get: (p: string) => auth(http.get(`/v1${p}`)),
      post: (p: string, body: object = {}, key?: string) =>
        auth(http.post(`/v1${p}`)).set(key === undefined ? {} : { 'Idempotency-Key': key }).send(body),
      patch: (p: string, body: object, key = randomUUID()) =>
        auth(http.patch(`/v1${p}`)).set('Idempotency-Key', key).send(body),
    };
  };

  /** A group whose members are [owner, ...others]; returns membership ids in that order. */
  async function group(owner: User, others: User[], simplifyDebts = true) {
    const g = (await as(owner).post('/groups', { name: 'Trip', groupType: 'TRIP' }, randomUUID()).expect(201)).body as Json;
    const inv = (await as(owner).post(`/groups/${g.scopeId}/invites`).expect(201)).body as Json;
    for (const u of others) await as(u).post('/invites/accept', { token: inv.token }).expect(200);
    if (!simplifyDebts) {
      const rev = (await as(owner).get(`/groups/${g.scopeId}`)).body.revision;
      await as(owner).patch(`/groups/${g.scopeId}`, { simplifyDebts: false, expectedRevision: rev }).expect(200);
    }
    const ids: string[] = [];
    for (const u of [owner, ...others]) {
      ids.push((await prisma.membership.findUniqueOrThrow({ where: { scopeId_userId: { scopeId: g.scopeId, userId: u.id } } })).id);
    }
    return { scopeId: g.scopeId as string, m: ids };
  }

  const body = (o: Partial<Json> & { payers: Json[]; participants: Json[] }) => ({
    title: 'Dinner', amountPaise: '120000', expenseDate: '2026-12-20', categoryId: food, splitMethod: 'EQUAL', ...o,
  });

  const nets = async (scopeId: string) => {
    const rows = await prisma.scopeBalance.findMany({ where: { scopeId } });
    return Object.fromEntries(rows.map((r) => [r.memberId, r.netPaise.toString()]));
  };

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    food = (await prisma.category.findUniqueOrThrow({ where: { code: 'food' } })).id;
    rent = (await prisma.category.findUniqueOrThrow({ where: { code: 'rent' } })).id;
    salary = (await prisma.category.findUniqueOrThrow({ where: { code: 'salary' } })).id;
  });

  afterAll(async () => {
    // Every projection must still match the immutable ledger after all tests.
    const drift = await prisma.$queryRaw<unknown[]>`SELECT * FROM balance_mismatches`;
    expect(drift).toEqual([]);
    await app.close();
  });

  it('T07: multi-payer expense posts +500 / −100 / −400 and updates spend', async () => {
    const [a, b, c] = await Promise.all(['Asha', 'Bharat', 'Chitra'].map((n) => makeUser(prisma, n)));
    const { scopeId, m } = await group(a, [b, c]);
    const res = await as(a).post(`/scopes/${scopeId}/expenses`, body({
      payers: [{ membershipId: m[0], paidPaise: '90000' }, { membershipId: m[1], paidPaise: '30000' }],
      participants: m.map((membershipId) => ({ membershipId })),
    }), randomUUID()).expect(201);

    expect(res.body).toMatchObject({ status: 'ACTIVE', revision: 1, myNetPaise: '50000', canEdit: true });
    expect(res.body.current.shares.map((s: Json) => s.sharePaise)).toEqual(['40000', '40000', '40000']);
    expect(await nets(scopeId)).toEqual({ [m[0]]: '50000', [m[1]]: '-10000', [m[2]]: '-40000' });

    const detail = (await as(c).get(`/groups/${scopeId}`).expect(200)).body;
    expect(detail).toMatchObject({ totalSpendPaise: '120000', mySharePaise: '40000', myNetPaise: '-40000' });

    const bal = (await as(b).get(`/scopes/${scopeId}/balances`).expect(200)).body;
    expect(bal.mode).toBe('SIMPLIFIED');
    expect(bal.members.find((x: Json) => x.membershipId === m[1])).toMatchObject({
      paidPaise: '30000', consumedPaise: '40000', netPaise: '-10000',
    });
    expect(bal.suggestions).toEqual([
      expect.objectContaining({ fromMembershipId: m[2], toMembershipId: m[0], amountPaise: '40000' }),
      expect.objectContaining({ fromMembershipId: m[1], toMembershipId: m[0], amountPaise: '10000' }),
    ]);
  });

  it('T08 and Example C: excluded payer; self-only expense still recorded', async () => {
    const [a, b, c] = await Promise.all(['A', 'B', 'C'].map((n) => makeUser(prisma, n)));
    const { scopeId, m } = await group(a, [b, c]);
    await as(a).post(`/scopes/${scopeId}/expenses`, body({
      amountPaise: '90000',
      payers: [{ membershipId: m[0], paidPaise: '90000' }],
      participants: [{ membershipId: m[1] }, { membershipId: m[2] }],
    }), randomUUID()).expect(201);
    expect(await nets(scopeId)).toEqual({ [m[0]]: '90000', [m[1]]: '-45000', [m[2]]: '-45000' });

    const self = await as(a).post(`/scopes/${scopeId}/expenses`, body({
      title: 'My own snack', amountPaise: '5000',
      payers: [{ membershipId: m[0], paidPaise: '5000' }],
      participants: [{ membershipId: m[0] }],
    }), randomUUID()).expect(201);
    expect(self.body.myNetPaise).toBe('0');
    expect((await as(a).get(`/groups/${scopeId}`)).body.totalSpendPaise).toBe('95000');
  });

  it('preview returns server-calculated shares without writing (M22)', async () => {
    const [a, b, c] = await Promise.all(['A', 'B', 'C'].map((n) => makeUser(prisma, n)));
    const { scopeId, m } = await group(a, [b, c]);
    const p = await as(a).post(`/scopes/${scopeId}/expenses/preview`, body({
      amountPaise: '10000',
      payers: [{ membershipId: m[0], paidPaise: '10000' }],
      participants: m.map((membershipId) => ({ membershipId })),
    })).expect(200);
    // T01: ₹100 / 3; the residual paise goes to the lowest membership ID.
    const shares = p.body.shares.map((s: Json) => BigInt(s.sharePaise));
    expect(shares.reduce((x: bigint, y: bigint) => x + y, 0n)).toBe(10000n);
    expect([...shares].sort((a: bigint, b: bigint) => (a < b ? -1 : a > b ? 1 : 0))).toEqual([3333n, 3333n, 3334n]);
    expect(await prisma.expense.count({ where: { scopeId } })).toBe(0);
  });

  it('all four split methods (T03 – T06) through the API', async () => {
    const [a, b, c] = await Promise.all(['A', 'B', 'C'].map((n) => makeUser(prisma, n)));
    const { scopeId, m } = await group(a, [b, c]);
    const post = (o: Json, status: number) =>
      as(a).post(`/scopes/${scopeId}/expenses`, body({ payers: [{ membershipId: m[0], paidPaise: o.amountPaise }], ...o } as never), randomUUID()).expect(status);

    const exact = await post({ amountPaise: '100000', splitMethod: 'EXACT', participants: [
      { membershipId: m[0], weight: '50000' }, { membershipId: m[1], weight: '30000' }, { membershipId: m[2], weight: '19900' },
    ] }, 422);
    expect(exact.body.code).toBe('EXACT_MISMATCH');

    const pct = await post({ amountPaise: '200000', splitMethod: 'PERCENT', participants: [
      { membershipId: m[0], weight: '5000' }, { membershipId: m[1], weight: '3000' }, { membershipId: m[2], weight: '2000' },
    ] }, 201);
    expect(pct.body.current.shares.map((s: Json) => s.sharePaise)).toEqual(['100000', '60000', '40000']);

    expect((await post({ amountPaise: '100', splitMethod: 'PERCENT', participants: m.map((membershipId) => ({ membershipId, weight: '3333' })) }, 422)).body.code)
      .toBe('PERCENT_MISMATCH');

    const shares = await post({ amountPaise: '120000', splitMethod: 'SHARES', participants: [
      { membershipId: m[0], weight: '2' }, { membershipId: m[1], weight: '1' }, { membershipId: m[2], weight: '1' },
    ] }, 201);
    expect(shares.body.current.shares.map((s: Json) => s.sharePaise)).toEqual(['60000', '30000', '30000']);

    expect((await post({ amountPaise: '100', splitMethod: 'SHARES', participants: [{ membershipId: m[0] }] }, 422)).body.code)
      .toBe('WEIGHT_REQUIRED');
  });

  it('T09 and BR-07 – BR-13: invalid input never posts', async () => {
    const [a, b] = await Promise.all(['A', 'B'].map((n) => makeUser(prisma, n)));
    const outsider = await makeUser(prisma, 'Outsider');
    const { scopeId, m } = await group(a, [b]);
    const send = (o: Partial<Json>) => as(a).post(`/scopes/${scopeId}/expenses`, body({
      payers: [{ membershipId: m[0], paidPaise: (o.amountPaise as string) ?? '120000' }],
      participants: [{ membershipId: m[0] }, { membershipId: m[1] }],
      ...o,
    } as never), randomUUID());

    for (const amountPaise of ['0', '-100', '1.5', '1e3']) {
      const r = await send({ amountPaise, payers: [{ membershipId: m[0], paidPaise: '1' }] });
      expect([400, 422]).toContain(r.status);
    }
    expect((await send({ amountPaise: '100000001' })).body.code).toBe('AMOUNT_TOO_LARGE');
    expect((await send({ title: '   ' })).body.code).toBe('TITLE_REQUIRED');
    expect((await send({ expenseDate: '2999-01-01' })).body.code).toBe('DATE_IN_FUTURE');
    expect((await send({ expenseDate: '2026-02-30' })).body.code).toBe('DATE_INVALID');
    expect((await send({ categoryId: salary })).body.code).toBe('CATEGORY_INVALID');
    expect((await send({ payers: [{ membershipId: m[0], paidPaise: '100000' }] })).body.code).toBe('PAYER_MISMATCH');
    expect((await send({ participants: [{ membershipId: m[0] }, { membershipId: m[0] }] })).body.code).toBe('DUPLICATE_MEMBER');
    expect((await send({ participants: [{ membershipId: randomUUID() }] })).body.code).toBe('MEMBER_NOT_ACTIVE');
    await as(outsider).post(`/scopes/${scopeId}/expenses`, body({
      payers: [{ membershipId: m[0], paidPaise: '120000' }], participants: [{ membershipId: m[0] }],
    }), randomUUID()).expect(404);
    expect(await prisma.expense.count({ where: { scopeId } })).toBe(0);
  });

  it('T31: same operation key replays; a changed amount is rejected', async () => {
    const [a, b] = await Promise.all(['A', 'B'].map((n) => makeUser(prisma, n)));
    const { scopeId, m } = await group(a, [b]);
    const key = randomUUID();
    const dto = body({ payers: [{ membershipId: m[0], paidPaise: '120000' }], participants: [{ membershipId: m[0] }, { membershipId: m[1] }] });
    const first = await as(a).post(`/scopes/${scopeId}/expenses`, dto, key).expect(201);
    const again = await as(a).post(`/scopes/${scopeId}/expenses`, dto, key).expect(201);
    expect(again.body.expenseId).toBe(first.body.expenseId);
    await as(a).post(`/scopes/${scopeId}/expenses`, { ...dto, amountPaise: '120001' }, key).expect(409);
    await as(a).post(`/scopes/${scopeId}/expenses`, dto).expect(400); // no key
    expect(await prisma.expense.count({ where: { scopeId } })).toBe(1);
    expect(await nets(scopeId)).toEqual({ [m[0]]: '60000', [m[1]]: '-60000' });
  });

  it('edit reverses and reposts atomically; history kept; permissions and revisions enforced (BR-32)', async () => {
    const [a, b, c] = await Promise.all(['A', 'B', 'C'].map((n) => makeUser(prisma, n)));
    const { scopeId, m } = await group(a, [b, c]);
    const created = (await as(b).post(`/scopes/${scopeId}/expenses`, body({
      payers: [{ membershipId: m[1], paidPaise: '120000' }], participants: m.map((membershipId) => ({ membershipId })),
    }), randomUUID()).expect(201)).body;

    const edit = (u: User, o: Partial<Json>) => as(u).patch(`/expenses/${created.expenseId}`, {
      ...body({ amountPaise: '90000', payers: [{ membershipId: m[1], paidPaise: '90000' }], participants: m.map((membershipId) => ({ membershipId })) }),
      expectedRevision: 1, reason: 'Wrong total', ...o,
    });

    await edit(c, {}).expect(403); // not the creator, not the owner
    await edit(b, { reason: undefined }).expect(400); // reason required
    const ok = await edit(b, {}).expect(200);
    expect(ok.body).toMatchObject({ revision: 2, current: { versionNo: 2, amountPaise: '90000' } });
    expect(ok.body.history.map((h: Json) => h.kind)).toEqual(['CREATED', 'EDITED']);
    expect(await nets(scopeId)).toEqual({ [m[0]]: '-30000', [m[1]]: '60000', [m[2]]: '-30000' });

    expect((await edit(b, {}).expect(409)).body.currentRevision).toBe(2); // stale
    await edit(a, { expectedRevision: 2, amountPaise: '60000', payers: [{ membershipId: m[1], paidPaise: '60000' }] }).expect(200); // owner may correct
    expect((await as(a).get(`/groups/${scopeId}`)).body.totalSpendPaise).toBe('60000');
    expect(await prisma.expenseVersion.count({ where: { expenseId: created.expenseId } })).toBe(3);
    expect(await prisma.ledgerEvent.count({ where: { scopeId } })).toBe(5); // 3 postings + 2 reversals
    expect(await prisma.auditEntry.count({ where: { action: 'EXPENSE_EDIT', targetId: created.expenseId } })).toBe(2);
  });

  it('BR-34: full reversal restores balances; spend excludes it; cannot reverse twice', async () => {
    const [a, b] = await Promise.all(['A', 'B'].map((n) => makeUser(prisma, n)));
    const { scopeId, m } = await group(a, [b]);
    const e = (await as(a).post(`/scopes/${scopeId}/expenses`, body({
      payers: [{ membershipId: m[0], paidPaise: '120000' }], participants: [{ membershipId: m[0] }, { membershipId: m[1] }],
    }), randomUUID()).expect(201)).body;

    await as(a).post(`/expenses/${e.expenseId}/reverse`, { expectedRevision: 1 }, randomUUID()).expect(400);
    const r = await as(a).post(`/expenses/${e.expenseId}/reverse`, { expectedRevision: 1, reason: 'Duplicate' }, randomUUID()).expect(200);
    expect(r.body).toMatchObject({ status: 'REVERSED', revision: 2, canEdit: false, myNetPaise: '0' });
    expect(r.body.history.at(-1)).toMatchObject({ kind: 'REVERSED', reason: 'Duplicate' });
    expect(await nets(scopeId)).toEqual({ [m[0]]: '0', [m[1]]: '0' });
    expect((await as(a).get(`/groups/${scopeId}`)).body.totalSpendPaise).toBe('0');
    expect((await as(a).post(`/expenses/${e.expenseId}/reverse`, { expectedRevision: 2, reason: 'x' }, randomUUID()).expect(422)).body.code)
      .toBe('EXPENSE_REVERSED');

    const list = (await as(a).get(`/scopes/${scopeId}/expenses`)).body;
    expect(list.items).toHaveLength(0);
    const all = (await as(a).get(`/scopes/${scopeId}/expenses?includeReversed=true`)).body;
    expect(all.items[0]).toMatchObject({ status: 'REVERSED', myNetPaise: '0' });
  });

  it('T16: correction after a confirmed settlement leaves the original debtor owed ₹100', async () => {
    const [a, b] = await Promise.all(['A', 'B'].map((n) => makeUser(prisma, n)));
    const { scopeId, m } = await group(a, [b]);
    const e = (await as(a).post(`/scopes/${scopeId}/expenses`, body({
      amountPaise: '100000', payers: [{ membershipId: m[0], paidPaise: '100000' }],
      participants: [{ membershipId: m[0] }, { membershipId: m[1] }],
    }), randomUUID()).expect(201)).body;

    await confirmSettlement(scopeId, m[1], m[0], 50000n, a.id); // B pays A ₹500
    expect(await nets(scopeId)).toEqual({ [m[0]]: '0', [m[1]]: '0' });

    await as(a).patch(`/expenses/${e.expenseId}`, {
      ...body({ amountPaise: '80000', payers: [{ membershipId: m[0], paidPaise: '80000' }], participants: [{ membershipId: m[0] }, { membershipId: m[1] }] }),
      expectedRevision: 1, reason: 'Bill was ₹800',
    }).expect(200);
    expect(await nets(scopeId)).toEqual({ [m[0]]: '-10000', [m[1]]: '10000' });
    const bal = (await as(b).get(`/scopes/${scopeId}/balances`)).body;
    expect(bal.members.find((x: Json) => x.membershipId === m[1])).toMatchObject({ repaidPaise: '50000', consumedPaise: '40000', netPaise: '10000' });
  });

  it('DB design fixture in direct mode: settlement cancels C→A, only B→A ₹100 remains', async () => {
    const [a, b, c] = await Promise.all(['Asha', 'Bharat', 'Chitra'].map((n) => makeUser(prisma, n)));
    const { scopeId, m } = await group(a, [b, c], false);
    await as(a).post(`/scopes/${scopeId}/expenses`, body({
      payers: [{ membershipId: m[0], paidPaise: '90000' }, { membershipId: m[1], paidPaise: '30000' }],
      participants: m.map((membershipId) => ({ membershipId })),
    }), randomUUID()).expect(201);

    let bal = (await as(a).get(`/scopes/${scopeId}/balances`)).body;
    expect(bal.mode).toBe('DIRECT');
    expect(bal.suggestions.map((s: Json) => [s.fromName, s.toName, s.amountPaise]).sort()).toEqual([
      ['Bharat', 'Asha', '10000'], ['Chitra', 'Asha', '40000'],
    ]);

    await confirmSettlement(scopeId, m[2], m[0], 40000n, a.id);
    bal = (await as(a).get(`/scopes/${scopeId}/balances`)).body;
    expect(bal.suggestions.map((s: Json) => [s.fromName, s.toName, s.amountPaise])).toEqual([['Bharat', 'Asha', '10000']]);
    expect(await nets(scopeId)).toEqual({ [m[0]]: '10000', [m[1]]: '-10000', [m[2]]: '0' });
    expect((await as(a).get(`/groups/${scopeId}`)).body.totalSpendPaise).toBe('120000'); // spend excludes repayments
  });

  it('T23 with real balances: a member who owes cannot leave', async () => {
    const [a, b] = await Promise.all(['A', 'B'].map((n) => makeUser(prisma, n)));
    const { scopeId, m } = await group(a, [b]);
    await as(a).post(`/scopes/${scopeId}/expenses`, body({
      payers: [{ membershipId: m[0], paidPaise: '120000' }], participants: [{ membershipId: m[0] }, { membershipId: m[1] }],
    }), randomUUID()).expect(201);
    expect((await as(b).post(`/groups/${scopeId}/leave`).expect(422)).body.code).toBe('MEMBER_HAS_BALANCE');
  });

  it('direct friend expenses work; a blocked friendship accepts no new expenses', async () => {
    const [a, b] = await Promise.all(['Ravi', 'Meera'].map((n) => makeUser(prisma, n)));
    const inv = (await as(a).post('/friends/invites').expect(201)).body;
    const f = (await as(b).post('/invites/accept', { token: inv.token }).expect(200)).body;
    const s = (await as(a).get(`/scopes/${f.scopeId}`).expect(200)).body;
    expect(s).toMatchObject({ kind: 'DIRECT', title: 'Meera', canPost: true });
    const [me, them] = [s.members.find((x: Json) => x.isMe).membershipId, s.members.find((x: Json) => !x.isMe).membershipId];

    await as(a).post(`/scopes/${f.scopeId}/expenses`, body({
      amountPaise: '50000', payers: [{ membershipId: me, paidPaise: '50000' }],
      participants: [{ membershipId: me }, { membershipId: them }],
    }), randomUUID()).expect(201);
    const friends = (await as(a).get('/friends')).body;
    expect(friends[0]).toMatchObject({ displayName: 'Meera', directNetPaise: '25000' });

    await as(b).post(`/friends/${f.friendshipId}/block`).expect(200);
    expect((await as(a).post(`/scopes/${f.scopeId}/expenses`, body({
      amountPaise: '100', payers: [{ membershipId: me, paidPaise: '100' }], participants: [{ membershipId: me }],
    }), randomUUID()).expect(422)).body.code).toBe('FRIENDSHIP_NOT_ACTIVE');
    // The recorded balance is untouched by blocking (BR-03).
    expect((await as(a).get(`/friends/${f.friendshipId}`)).body.direct.myNetPaise).toBe('25000');
  });

  it('lists newest first with filters and cursor pagination', async () => {
    const [a, b] = await Promise.all(['A', 'B'].map((n) => makeUser(prisma, n)));
    const { scopeId, m } = await group(a, [b]);
    for (const [i, date] of ['2026-12-01', '2026-12-05', '2026-12-03'].entries()) {
      await as(a).post(`/scopes/${scopeId}/expenses`, body({
        title: `E${i}`, expenseDate: date, categoryId: i === 1 ? rent : food, amountPaise: '1000',
        payers: [{ membershipId: m[i === 2 ? 1 : 0], paidPaise: '1000' }], participants: [{ membershipId: m[0] }, { membershipId: m[1] }],
      }), randomUUID()).expect(201);
    }
    const p1 = (await as(b).get(`/scopes/${scopeId}/expenses?limit=2`)).body;
    expect(p1.items.map((x: Json) => x.expenseDate)).toEqual(['2026-12-05', '2026-12-03']);
    const p2 = (await as(b).get(`/scopes/${scopeId}/expenses?limit=2&cursor=${p1.nextCursor}`)).body;
    expect(p2.items.map((x: Json) => x.expenseDate)).toEqual(['2026-12-01']);
    expect(p2.nextCursor).toBeNull();

    expect((await as(b).get(`/scopes/${scopeId}/expenses?categoryId=${rent}`)).body.items.map((x: Json) => x.title)).toEqual(['E1']);
    expect((await as(b).get(`/scopes/${scopeId}/expenses?payerMembershipId=${m[1]}`)).body.items[0]).toMatchObject({
      title: 'E2', payerSummary: { isMe: true, count: 1 },
    });
    expect((await as(b).get(`/scopes/${scopeId}/expenses?from=2026-12-02&to=2026-12-04`)).body.items.map((x: Json) => x.title)).toEqual(['E2']);
    await as(b).get(`/scopes/${scopeId}/expenses?cursor=garbage`).expect(400);
  });

  it('categories exclude personal-only ones and end with Other', async () => {
    const u = await makeUser(prisma);
    const cats = (await as(u).get('/categories').expect(200)).body as Json[];
    expect(cats.at(-1)!.code).toBe('other');
    expect(cats.map((c) => c.code)).not.toContain('salary');
  });

  /**
   * Step 4 will post settlements through the claims API. Until then tests
   * post a confirmed settlement directly through the same ledger service.
   */
  async function confirmSettlement(scopeId: string, debtor: string, creditor: string, amount: bigint, actorUserId: string) {
    const ledger = app.get(LedgerService);
    await prisma.$transaction(async (tx) => {
      await lockScope(tx, scopeId);
      const claim = await tx.settlementClaim.create({
        data: { scopeId, debtorId: debtor, creditorId: creditor, amountPaise: amount, method: 'CASH', status: 'PENDING' },
      });
      const revision = await bumpScope(tx, scopeId, { type: 'SETTLEMENT_CONFIRMED', claimId: claim.id });
      await ledger.post(tx, {
        scopeId, revision, kind: 'SETTLEMENT', actorUserId, claimId: claim.id, deltas: settlementDeltas(debtor, creditor, amount),
      });
      await tx.settlementClaim.update({ where: { id: claim.id }, data: { status: 'CONFIRMED', revision: 2 } });
    });
  }
});
