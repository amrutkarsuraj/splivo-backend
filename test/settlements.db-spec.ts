/**
 * Step 4: settlement claims over HTTP against a real PostgreSQL engine.
 * Covers BR-24 – BR-30, BR-35 and QA T10 – T13, T19, T20, T24.
 */
import type { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { PrismaService } from '../src/common/prisma/prisma.service.js';
import { createTestApp, makeUser } from './db/harness.js';

type User = Awaited<ReturnType<typeof makeUser>>;
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe('settlement claims (HTTP + DB)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let food: string;

  const as = (u: User) => {
    const http = request(app.getHttpServer());
    const auth = (r: request.Test) => r.set('Authorization', `Bearer ${u.token}`);
    return {
      get: (p: string) => auth(http.get(`/v1${p}`)),
      post: (p: string, body: object = {}, key: string | null = randomUUID()) =>
        auth(http.post(`/v1${p}`)).set(key === null ? {} : { 'Idempotency-Key': key }).send(body),
      patch: (p: string, body: object, key = randomUUID()) =>
        auth(http.patch(`/v1${p}`)).set('Idempotency-Key', key).send(body),
    };
  };

  async function group(owner: User, others: User[], simplifyDebts = true) {
    const g = (await as(owner).post('/groups', { name: 'Flat', groupType: 'FLAT' }).expect(201)).body as Json;
    const inv = (await as(owner).post(`/groups/${g.scopeId}/invites`, {}, null).expect(201)).body as Json;
    for (const u of others) await as(u).post('/invites/accept', { token: inv.token }, null).expect(200);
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

  /** A paid `rupees`, split equally between A and `with`: everyone else owes A rupees/n each. */
  const expense = (u: User, scopeId: string, payer: string, members: string[], paise: string) =>
    as(u).post(`/scopes/${scopeId}/expenses`, {
      title: 'Groceries', amountPaise: paise, expenseDate: '2026-12-20', categoryId: food, splitMethod: 'EQUAL',
      payers: [{ membershipId: payer, paidPaise: paise }], participants: members.map((membershipId) => ({ membershipId })),
    }).expect(201);

  const claim = (u: User, scopeId: string, to: string, amountPaise: string, extra: Json = {}) =>
    as(u).post(`/scopes/${scopeId}/claims`, { creditorMembershipId: to, amountPaise, method: 'UPI', ...extra });

  const nets = async (scopeId: string) => {
    const rows = await prisma.scopeBalance.findMany({ where: { scopeId } });
    return Object.fromEntries(rows.map((r) => [r.memberId, r.netPaise.toString()]));
  };

  /** A owes nothing; B owes A ₹1,000. */
  async function owesThousand() {
    const [a, b] = await Promise.all(['Asha', 'Bharat'].map((n) => makeUser(prisma, n)));
    const g = await group(a, [b]);
    await expense(a, g.scopeId, g.m[0], g.m, '200000');
    return { a, b, ...g };
  }

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    food = (await prisma.category.findUniqueOrThrow({ where: { code: 'food' } })).id;
  });

  afterAll(async () => {
    const drift = await prisma.$queryRaw<unknown[]>`SELECT * FROM balance_mismatches`;
    expect(drift).toEqual([]);
    await app.close();
  });

  it('T10/T11/T24: a pending ₹400 claim keeps ₹1,000 confirmed and leaves ₹600 claimable', async () => {
    const { a, b, scopeId, m } = await owesThousand();
    await prisma.user.update({ where: { id: a.id }, data: { upiId: 'asha@okbank' } });

    let opts = (await as(b).get(`/scopes/${scopeId}/settle-options`).expect(200)).body;
    expect(opts.receivers).toEqual([
      expect.objectContaining({ membershipId: m[0], upiId: 'asha@okbank', outstandingPaise: '100000', availablePaise: '100000' }),
    ]);
    // A owes nobody, so A sees no receivers (and never B's UPI ID).
    expect((await as(a).get(`/scopes/${scopeId}/settle-options`)).body.receivers).toEqual([]);

    const c = (await claim(b, scopeId, m[0], '40000', { reference: 'UTR123' }).expect(201)).body;
    expect(c).toMatchObject({ status: 'PENDING', myRole: 'DEBTOR', canCancel: true, canConfirm: false, receiverConfirmed: false });
    expect(await nets(scopeId)).toEqual({ [m[0]]: '100000', [m[1]]: '-100000' });

    opts = (await as(b).get(`/scopes/${scopeId}/settle-options`)).body;
    expect(opts.receivers[0]).toMatchObject({ outstandingPaise: '100000', availablePaise: '60000' });
    const bal = (await as(a).get(`/scopes/${scopeId}/balances`)).body;
    expect(bal.pendingClaims).toEqual([expect.objectContaining({ claimId: c.claimId, amountPaise: '40000', fromName: 'Bharat' })]);

    const list = (await as(a).get(`/scopes/${scopeId}/claims?status=open`)).body.items;
    expect(list).toEqual([expect.objectContaining({ claimId: c.claimId, awaitingMe: true })]);
  });

  it('T12: claiming more than is available is rejected and creates nothing', async () => {
    const { b, scopeId, m } = await owesThousand();
    await claim(b, scopeId, m[0], '40000').expect(201);
    const res = await claim(b, scopeId, m[0], '60001').expect(422);
    expect(res.body).toMatchObject({ code: 'CLAIM_EXCEEDS_AVAILABLE', availablePaise: '60000' });
    expect(await prisma.settlementClaim.count({ where: { scopeId } })).toBe(1);
    // Someone who owes nothing cannot claim to have paid.
    expect((await claim(b, scopeId, m[1], '100').expect(422)).body.code).toBe('RECEIVER_INVALID');
  });

  it('T13/BR-29: only the receiver confirms; a repeated confirmation posts once', async () => {
    const { a, b, scopeId, m } = await owesThousand();
    const c = (await claim(b, scopeId, m[0], '40000').expect(201)).body;

    expect((await as(b).post(`/claims/${c.claimId}/confirm`, { expectedRevision: 1 }).expect(403)).body.code).toBe('NOT_ALLOWED_FOR_ROLE');
    const ok = (await as(a).post(`/claims/${c.claimId}/confirm`, { expectedRevision: 1 }).expect(200)).body;
    expect(ok).toMatchObject({ status: 'CONFIRMED', receiverConfirmed: true, canRequestReversal: true });
    expect(ok.timeline.map((t: Json) => t.to)).toEqual(['PENDING', 'CONFIRMED']);
    expect(await nets(scopeId)).toEqual({ [m[0]]: '60000', [m[1]]: '-60000' });

    // A second tap (new key, stale revision) returns the same posting.
    await as(a).post(`/claims/${c.claimId}/confirm`, { expectedRevision: 1 }).expect(200);
    expect(await prisma.ledgerEvent.count({ where: { claimId: c.claimId } })).toBe(1);
    expect(await nets(scopeId)).toEqual({ [m[0]]: '60000', [m[1]]: '-60000' });

    const bal = (await as(a).get(`/scopes/${scopeId}/balances`)).body;
    expect(bal.members.find((x: Json) => x.membershipId === m[1])).toMatchObject({ repaidPaise: '40000' });
    expect(bal.pendingClaims).toEqual([]);
  });

  it('BR-26a/T33/T34: the receiver records a payment they got: posts at once, within what is owed, retry-safe', async () => {
    const { a, b, scopeId, m } = await owesThousand();
    const received = (body: Json, u = a, key: string | null = randomUUID()) =>
      as(u).post(`/scopes/${scopeId}/claims/received`, { debtorMembershipId: m[1], method: 'CASH', ...body }, key);

    // Settle options tell the receiver what can be recorded.
    expect((await as(a).get(`/scopes/${scopeId}/settle-options`)).body.debtors).toEqual([
      expect.objectContaining({ membershipId: m[1], outstandingPaise: '100000', availablePaise: '100000' }),
    ]);
    // Never more than is owed; the payer cannot use this route to wipe their own debt.
    expect((await received({ amountPaise: '100001' }).expect(422)).body.code).toBe('CLAIM_EXCEEDS_AVAILABLE');
    expect((await received({ debtorMembershipId: m[0], amountPaise: '100' }, b).expect(422)).body.code).toBe('CLAIM_EXCEEDS_AVAILABLE');
    expect((await received({ debtorMembershipId: m[0], amountPaise: '100' }).expect(422)).body.code).toBe('PAYER_INVALID');

    // A pending claim from the payer reserves its part.
    await claim(b, scopeId, m[0], '30000').expect(201);
    expect((await received({ amountPaise: '70001' }).expect(422)).body.code).toBe('CLAIM_EXCEEDS_AVAILABLE');

    const key = randomUUID();
    const r = (await received({ amountPaise: '70000', reference: 'cash at dinner' }, a, key).expect(201)).body;
    expect(r).toMatchObject({ status: 'CONFIRMED', receiverConfirmed: true, amountPaise: '70000' });
    expect(r.timeline.map((t: Json) => t.to)).toEqual(['PENDING', 'CONFIRMED']);
    expect(await nets(scopeId)).toEqual({ [m[0]]: '30000', [m[1]]: '-30000' });

    // A retry with the same key does not post twice.
    expect((await received({ amountPaise: '70000', reference: 'cash at dinner' }, a, key).expect(201)).body.claimId).toBe(r.claimId);
    expect(await prisma.ledgerEvent.count({ where: { claimId: r.claimId } })).toBe(1);
    // The payer is told, and the audit log names who recorded it.
    expect(await prisma.outbox.count({ where: { eventType: 'CLAIM_CONFIRMED', dedupeKey: { contains: r.claimId } } })).toBe(1);
    expect(await prisma.auditEntry.count({ where: { action: 'CLAIM_RECORD_RECEIVED', targetId: r.claimId, userId: a.id } })).toBe(1);
  });

  it('M28: rejecting needs a reason and leaves balances unchanged', async () => {
    const { a, b, scopeId, m } = await owesThousand();
    const c = (await claim(b, scopeId, m[0], '100000').expect(201)).body;
    await as(a).post(`/claims/${c.claimId}/reject`, { expectedRevision: 1 }).expect(400);
    const r = (await as(a).post(`/claims/${c.claimId}/reject`, { expectedRevision: 1, reason: 'Nothing arrived' }).expect(200)).body;
    expect(r).toMatchObject({ status: 'REJECTED', decisionReason: 'Nothing arrived', canConfirm: false });
    expect(await nets(scopeId)).toEqual({ [m[0]]: '100000', [m[1]]: '-100000' });
    // The reservation is released.
    expect((await as(b).get(`/scopes/${scopeId}/settle-options`)).body.receivers[0].availablePaise).toBe('100000');
  });

  it('T19: two concurrent ₹700 claims on ₹1,000: exactly one is accepted', async () => {
    const { b, scopeId, m } = await owesThousand();
    const results = await Promise.all([claim(b, scopeId, m[0], '70000'), claim(b, scopeId, m[0], '70000')]);
    expect(results.map((r) => r.status).sort((x, y) => x - y)).toEqual([201, 422]);
    expect(await prisma.settlementClaim.count({ where: { scopeId, status: 'PENDING' } })).toBe(1);
  });

  it('T20/BR-30: an edit that shrinks the debt moves the claim to needs-review, whole', async () => {
    const { a, b, scopeId, m } = await owesThousand();
    const c = (await claim(b, scopeId, m[0], '80000').expect(201)).body;
    const e = (await prisma.expense.findFirstOrThrow({ where: { scopeId } }));

    await as(a).patch(`/expenses/${e.id}`, {
      title: 'Groceries', amountPaise: '100000', expenseDate: '2026-12-20', categoryId: food, splitMethod: 'EQUAL',
      payers: [{ membershipId: m[0], paidPaise: '100000' }], participants: m.map((membershipId) => ({ membershipId })),
      expectedRevision: 1, reason: 'Half was mine',
    }).expect(200);

    let d = (await as(b).get(`/claims/${c.claimId}`)).body;
    expect(d).toMatchObject({ status: 'NEEDS_REVIEW', amountPaise: '80000', canSubmit: true, canCancel: true });
    expect(d.timeline.at(-1).reason).toMatch(/Balances changed/);
    expect((await as(a).post(`/claims/${c.claimId}/confirm`, { expectedRevision: d.revision }).expect(422)).body.code).toBe('CLAIM_STATUS_INVALID');
    // Resubmitting the same amount still does not fit (₹800 > ₹500 owed).
    expect((await as(b).post(`/claims/${c.claimId}/submit`, { expectedRevision: d.revision }).expect(422)).body.code).toBe('CLAIM_EXCEEDS_AVAILABLE');

    d = (await as(b).post(`/claims/${c.claimId}/cancel`, { expectedRevision: d.revision, reason: 'Sorted it out' }).expect(200)).body;
    expect(d.status).toBe('CANCELLED');
    expect(await nets(scopeId)).toEqual({ [m[0]]: '50000', [m[1]]: '-50000' });
  });

  it('M26/M27: a UPI hand-off starts INITIATED, reserves nothing, then "I have paid" submits it', async () => {
    const { a, b, scopeId, m } = await owesThousand();
    const c = (await claim(b, scopeId, m[0], '100000', { stage: 'INITIATED' }).expect(201)).body;
    expect(c).toMatchObject({ status: 'INITIATED', canSubmit: true, canConfirm: false });
    expect((await as(b).get(`/scopes/${scopeId}/settle-options`)).body.receivers[0].availablePaise).toBe('100000');
    expect((await as(a).post(`/claims/${c.claimId}/confirm`, { expectedRevision: 1 }).expect(422)).body.code).toBe('CLAIM_STATUS_INVALID');

    await as(b).post(`/claims/${c.claimId}/submit`, { expectedRevision: 2 }).expect(409);
    const s = (await as(b).post(`/claims/${c.claimId}/submit`, { expectedRevision: 1, reference: 'UTR9' }).expect(200)).body;
    expect(s).toMatchObject({ status: 'PENDING', paymentReference: 'UTR9' });
    await as(a).post(`/claims/${c.claimId}/confirm`, { expectedRevision: s.revision }).expect(200);
    expect(await nets(scopeId)).toEqual({ [m[0]]: '0', [m[1]]: '0' });
    expect((await as(a).get(`/scopes/${scopeId}/balances`)).body.allSettled).toBe(true);
  });

  it('BR-35: a confirmed settlement is undone only when the other party approves', async () => {
    const { a, b, scopeId, m } = await owesThousand();
    const c = (await claim(b, scopeId, m[0], '100000').expect(201)).body;
    await as(a).post(`/claims/${c.claimId}/confirm`, { expectedRevision: 1 }).expect(200);

    const r = (await as(b).post(`/claims/${c.claimId}/reversal-requests`, { reason: 'Paid the wrong person' }).expect(201)).body;
    const reqId = r.reversalRequest.requestId;
    expect(r.reversalRequest).toMatchObject({ requestedByMe: true, canApprove: false, canDecline: true });
    expect((await as(a).post(`/claims/${c.claimId}/reversal-requests`, { reason: 'again' }).expect(409)).body.code).toBe('REVERSAL_ALREADY_REQUESTED');
    expect((await as(b).post(`/reversal-requests/${reqId}/approve`).expect(422)).body.code).toBe('APPROVAL_FROM_OTHER_PARTY');
    expect(await nets(scopeId)).toEqual({ [m[0]]: '0', [m[1]]: '0' });

    const done = (await as(a).post(`/reversal-requests/${reqId}/approve`).expect(200)).body;
    expect(done.status).toBe('REVERSED');
    expect(done.reversalRequest.status).toBe('EXECUTED');
    expect(await nets(scopeId)).toEqual({ [m[0]]: '100000', [m[1]]: '-100000' });
    // Approving again is harmless and posts nothing more.
    await as(a).post(`/reversal-requests/${reqId}/approve`).expect(200);
    expect(await prisma.ledgerEvent.count({ where: { scopeId, kind: 'REVERSAL' } })).toBe(1);
    const bal = (await as(a).get(`/scopes/${scopeId}/balances`)).body;
    expect(bal.members.find((x: Json) => x.membershipId === m[1]).repaidPaise).toBe('0');
  });

  it('BR-35: a declined undo request changes nothing and a new one can be made', async () => {
    const { a, b, scopeId, m } = await owesThousand();
    const c = (await claim(b, scopeId, m[0], '50000').expect(201)).body;
    await as(a).post(`/claims/${c.claimId}/confirm`, { expectedRevision: 1 }).expect(200);
    const r = (await as(a).post(`/claims/${c.claimId}/reversal-requests`, { reason: 'Typo' }).expect(201)).body;
    const d = (await as(b).post(`/reversal-requests/${r.reversalRequest.requestId}/decline`).expect(200)).body;
    expect(d).toMatchObject({ status: 'CONFIRMED', canRequestReversal: true });
    expect(d.reversalRequest.status).toBe('REJECTED');
    await as(a).post(`/claims/${c.claimId}/reversal-requests`, { reason: 'Typo, really' }).expect(201);
    expect(await nets(scopeId)).toEqual({ [m[0]]: '50000', [m[1]]: '-50000' });
  });

  it('BR-28 direct mode: only a displayed edge can be claimed', async () => {
    const [a, b, c] = await Promise.all(['Asha', 'Bharat', 'Chitra'].map((n) => makeUser(prisma, n)));
    const { scopeId, m } = await group(a, [b, c], false);
    // A pays ₹600 for A+B (B→A ₹300); B pays ₹600 for B+C (C→B ₹300). Direct mode keeps the chain.
    await expense(a, scopeId, m[0], [m[0], m[1]], '60000');
    await expense(b, scopeId, m[1], [m[1], m[2]], '60000');

    const opts = (await as(c).get(`/scopes/${scopeId}/settle-options`)).body;
    expect(opts.mode).toBe('DIRECT');
    expect(opts.receivers.map((r: Json) => [r.membershipId, r.availablePaise])).toEqual([[m[1], '30000']]);
    expect((await claim(c, scopeId, m[0], '100').expect(422)).body.code).toBe('CLAIM_EXCEEDS_AVAILABLE');

    const x = (await claim(c, scopeId, m[1], '30000').expect(201)).body;
    await as(b).post(`/claims/${x.claimId}/confirm`, { expectedRevision: 1 }).expect(200);
    expect(await nets(scopeId)).toEqual({ [m[0]]: '30000', [m[1]]: '-30000', [m[2]]: '0' });
  });

  it('BR-14/BR-50: idempotent create, key reuse with a new payload, hidden from outsiders', async () => {
    const { b, scopeId, m } = await owesThousand();
    const outsider = await makeUser(prisma, 'Eve');
    const key = randomUUID();
    const first = (await claim(b, scopeId, m[0], '10000', {}).set('Idempotency-Key', key).expect(201)).body;
    const again = (await as(b).post(`/scopes/${scopeId}/claims`, { creditorMembershipId: m[0], amountPaise: '10000', method: 'UPI' }, key).expect(201)).body;
    expect(again.claimId).toBe(first.claimId);
    expect((await as(b).post(`/scopes/${scopeId}/claims`, { creditorMembershipId: m[0], amountPaise: '20000', method: 'UPI' }, key).expect(409)).body.code)
      .toBe('IDEMPOTENCY_KEY_REUSED');
    await as(b).post(`/scopes/${scopeId}/claims`, { creditorMembershipId: m[0], amountPaise: '100', method: 'UPI' }, null).expect(400);

    await as(outsider).get(`/claims/${first.claimId}`).expect(404);
    await as(outsider).get(`/scopes/${scopeId}/settle-options`).expect(404);
    await claim(outsider, scopeId, m[0], '100').expect(404);
    expect((await claim(b, scopeId, m[0], '100', { paidDate: '2999-01-01' }).expect(422)).body.code).toBe('DATE_IN_FUTURE');
  });

  it('BR-06: once the claim is confirmed in full, the debtor can leave', async () => {
    const { a, b, scopeId, m } = await owesThousand();
    const c = (await claim(b, scopeId, m[0], '100000').expect(201)).body;
    await as(a).post(`/claims/${c.claimId}/confirm`, { expectedRevision: 1 }).expect(200);
    // Settled in full: B can now leave.
    await as(b).post(`/groups/${scopeId}/leave`, {}, null).expect(200);
  });
});
