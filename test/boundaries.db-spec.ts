/**
 * Positive and negative boundary tests: for each rule, the last valid value is
 * accepted and the first invalid one is refused, and a refused request writes
 * nothing. Complements the business-rule specs (expenses, settlements, step6).
 */
import type { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { PrismaService } from '../src/common/prisma/prisma.service.js';
import { createTestApp, makeUser } from './db/harness.js';

type User = Awaited<ReturnType<typeof makeUser>>;
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** YYYY-MM-DD in India (the app's calendar), `days` from today. */
const istDate = (days = 0) => new Date(Date.now() + 5.5 * 3600_000 + days * 86_400_000).toISOString().slice(0, 10);

describe('boundaries: last valid value accepted, first invalid refused', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let food: string, salary: string;

  const as = (u: User) => {
    const http = request(app.getHttpServer());
    const auth = (r: request.Test) => r.set('Authorization', `Bearer ${u.token}`);
    return {
      get: (p: string) => auth(http.get(`/v1${p}`)),
      post: (p: string, body: object = {}) => auth(http.post(`/v1${p}`)).set('Idempotency-Key', randomUUID()).send(body),
      patch: (p: string, body: object) => auth(http.patch(`/v1${p}`)).set('Idempotency-Key', randomUUID()).send(body),
    };
  };

  async function group(owner: User, others: User[]) {
    const g = (await as(owner).post('/groups', { name: 'Trip', groupType: 'TRIP' }).expect(201)).body as Json;
    const inv = (await as(owner).post(`/groups/${g.scopeId}/invites`).expect(201)).body as Json;
    for (const u of others) await as(u).post('/invites/accept', { token: inv.token }).expect(200);
    const m: string[] = [];
    for (const u of [owner, ...others]) {
      m.push((await prisma.membership.findUniqueOrThrow({ where: { scopeId_userId: { scopeId: g.scopeId, userId: u.id } } })).id);
    }
    return { scopeId: g.scopeId as string, m };
  }

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    food = (await prisma.category.findUniqueOrThrow({ where: { code: 'food' } })).id;
    salary = (await prisma.category.findUniqueOrThrow({ where: { code: 'salary' } })).id;
  });

  afterAll(async () => {
    const drift = await prisma.$queryRaw<unknown[]>`SELECT * FROM balance_mismatches`;
    expect(drift).toEqual([]);
    await app.close();
  });

  describe('expenses', () => {
    let a: User, b: User, scopeId: string, m: string[];
    beforeAll(async () => {
      [a, b] = await Promise.all([makeUser(prisma, 'Asha'), makeUser(prisma, 'Bharat')]);
      ({ scopeId, m } = await group(a, [b]));
    });

    /** An equal split between both members, paid in full by Asha. */
    const expense = (o: Json = {}) => {
      const amountPaise = (o.amountPaise as string) ?? '1000';
      return as(a).post(`/scopes/${scopeId}/expenses`, {
        title: 'Dinner', amountPaise, expenseDate: istDate(), categoryId: food, splitMethod: 'EQUAL',
        payers: [{ membershipId: m[0], paidPaise: amountPaise }],
        participants: [{ membershipId: m[0] }, { membershipId: m[1] }],
        ...o,
      });
    };
    const refused = async (o: Json, code?: string) => {
      const before = await prisma.expense.count({ where: { scopeId } });
      const r = await expense(o);
      expect(r.status, JSON.stringify(o).slice(0, 80)).toBeGreaterThanOrEqual(400);
      expect(r.status).toBeLessThan(500);
      if (code) expect(r.body.code).toBe(code);
      expect(await prisma.expense.count({ where: { scopeId } })).toBe(before);
      return r;
    };

    it('amount: ₹0.01 and ₹10,00,000 accepted; ₹0, ₹10,00,000.01 and malformed strings refused', async () => {
      await expense({ amountPaise: '1' }).expect(201);
      await expense({ amountPaise: '100000000' }).expect(201);
      await refused({ amountPaise: '100000001' }, 'AMOUNT_TOO_LARGE');
      for (const bad of ['0', '-1', '00', '0100', ' 100', '100 ', '+100', '1,000', '10.50', '1e3', '0x10', '१००', '']) {
        await refused({ amountPaise: bad, payers: [{ membershipId: m[0], paidPaise: '1' }] });
      }
    });

    it('title: 1 and 120 characters (and emoji) accepted; blank and 121 refused', async () => {
      await expense({ title: 'T' }).expect(201);
      await expense({ title: 'x'.repeat(120) }).expect(201);
      await expense({ title: '🍕 Pizza night' }).expect(201);
      await refused({ title: 'x'.repeat(121) });
      await refused({ title: '' });
      await refused({ title: '   ' }, 'TITLE_REQUIRED');
    });

    it('notes: 1000 characters accepted; 1001 refused', async () => {
      await expense({ notes: 'n'.repeat(1000) }).expect(201);
      await refused({ notes: 'n'.repeat(1001) });
    });

    it('date: today and a leap day accepted; tomorrow, impossible dates and other formats refused', async () => {
      await expense({ expenseDate: istDate() }).expect(201);
      await expense({ expenseDate: '2024-02-29' }).expect(201);
      await refused({ expenseDate: istDate(2) }, 'DATE_IN_FUTURE');
      await refused({ expenseDate: '2025-02-29' }, 'DATE_INVALID');
      await refused({ expenseDate: '2026-13-01' }, 'DATE_INVALID');
      await refused({ expenseDate: '2026-00-10' }, 'DATE_INVALID');
      for (const bad of ['20-12-2026', '2026/12/20', '2026-12-20T10:00:00Z', 'yesterday']) await refused({ expenseDate: bad });
    });

    it('category: an expense category accepted; an income-only or unknown one refused', async () => {
      await expense({ categoryId: food }).expect(201);
      await refused({ categoryId: salary }, 'CATEGORY_INVALID');
      await refused({ categoryId: randomUUID() });
    });

    it('payers: amounts must add up to the total exactly, to the paisa', async () => {
      const both = (x: string, y: string) => ({ amountPaise: '1000', payers: [{ membershipId: m[0], paidPaise: x }, { membershipId: m[1], paidPaise: y }] });
      await expense(both('999', '1')).expect(201);
      await refused(both('999', '2'), 'PAYER_MISMATCH');
      await refused(both('998', '1'), 'PAYER_MISMATCH');
    });

    it('EXACT: shares equal to the total accepted; one paisa off either way refused', async () => {
      const exact = (x: string, y: string) => ({ splitMethod: 'EXACT', participants: [{ membershipId: m[0], weight: x }, { membershipId: m[1], weight: y }] });
      await expense(exact('600', '400')).expect(201);
      await expense(exact('1000', '0')).expect(201);
      await refused(exact('600', '401'));
      await refused(exact('600', '399'));
    });

    it('PERCENT: 100.00% accepted (in basis points); 99.99% and 100.01% refused', async () => {
      const pct = (x: string, y: string) => ({ splitMethod: 'PERCENT', participants: [{ membershipId: m[0], weight: x }, { membershipId: m[1], weight: y }] });
      await expense(pct('3333', '6667')).expect(201);
      await refused(pct('3333', '6666'));
      await refused(pct('3333', '6668'));
    });

    it('SHARES: positive weights accepted; all-zero weights refused', async () => {
      const shares = (x: string, y: string) => ({ splitMethod: 'SHARES', participants: [{ membershipId: m[0], weight: x }, { membershipId: m[1], weight: y }] });
      await expense(shares('1', '2')).expect(201);
      await refused(shares('0', '0'));
    });

    it('participants: one person is a valid expense; none, duplicates and outsiders refused', async () => {
      await expense({ participants: [{ membershipId: m[0] }] }).expect(201);
      await refused({ participants: [] });
      await refused({ participants: [{ membershipId: m[0] }, { membershipId: m[0] }] }, 'DUPLICATE_MEMBER');
      await refused({ participants: [{ membershipId: randomUUID() }] }, 'MEMBER_NOT_ACTIVE');
      await refused({ splitMethod: 'HALF' });
    });

    it('editing: the current revision is accepted; a stale or missing revision is refused', async () => {
      const e = (await expense({ title: 'Edit me' }).expect(201)).body as Json;
      const base = (await as(a).get(`/expenses/${e.expenseId}`).expect(200)).body as Json;
      const edit = (rev: unknown) => as(a).patch(`/expenses/${e.expenseId}`, {
        title: 'Edited', amountPaise: '1000', expenseDate: istDate(), categoryId: food, splitMethod: 'EQUAL',
        payers: [{ membershipId: m[0], paidPaise: '1000' }], participants: [{ membershipId: m[0] }, { membershipId: m[1] }],
        expectedRevision: rev, reason: 'typo',
      });
      expect((await edit(base.revision)).status).toBe(200);
      expect((await edit(base.revision)).status).toBe(409);
      expect((await edit(undefined)).status).toBe(400);
      expect((await edit(0)).status).toBe(400);
    });
  });

  describe('settlements', () => {
    /** Bharat owes Asha ₹500 (₹1,000 dinner split equally). */
    async function owes500() {
      const [a, b, c] = await Promise.all(['Asha', 'Bharat', 'Chitra'].map((n) => makeUser(prisma, n)));
      const { scopeId, m } = await group(a, [b, c]);
      await as(a).post(`/scopes/${scopeId}/expenses`, {
        title: 'Dinner', amountPaise: '100000', expenseDate: istDate(), categoryId: food, splitMethod: 'EQUAL',
        payers: [{ membershipId: m[0], paidPaise: '100000' }], participants: [{ membershipId: m[0] }, { membershipId: m[1] }],
      }).expect(201);
      return { a, b, c, scopeId, m };
    }

    it('pay: exactly what is owed accepted; one paisa more, zero and self-payment refused', async () => {
      const { b, scopeId, m } = await owes500();
      const pay = (amountPaise: string, to = m[0]) => as(b).post(`/scopes/${scopeId}/claims`, { creditorMembershipId: to, amountPaise, method: 'CASH' });
      expect((await pay('50001')).body.code).toBe('CLAIM_EXCEEDS_AVAILABLE');
      expect((await pay('0')).status).toBe(400);
      expect((await pay('-5')).status).toBe(400);
      expect([400, 422]).toContain((await pay('100', m[1])).status);
      expect((await pay('50000')).status).toBe(201);
      // Nothing left to claim now: even ₹0.01 is refused.
      expect((await pay('1')).body.code).toBe('CLAIM_EXCEEDS_AVAILABLE');
      expect(await prisma.settlementClaim.count({ where: { scopeId } })).toBe(1);
    });

    it('pay: someone with no part in the debt cannot claim; an outsider gets 404', async () => {
      const { c, scopeId, m } = await owes500();
      const outsider = await makeUser(prisma, 'Outsider');
      const body = { creditorMembershipId: m[0], amountPaise: '100', method: 'UPI' };
      expect((await as(c).post(`/scopes/${scopeId}/claims`, body)).status).toBe(422);
      expect((await as(outsider).post(`/scopes/${scopeId}/claims`, body)).status).toBe(404);
      for (const method of ['PAYTM', 'upi', '']) {
        expect((await as(c).post(`/scopes/${scopeId}/claims`, { ...body, method })).status).toBe(400);
      }
    });

    it('mark received: up to what is owed accepted; more refused; only the person owed can record it', async () => {
      const { a, b, scopeId, m } = await owes500();
      const received = (u: User, amountPaise: string, from = m[1]) =>
        as(u).post(`/scopes/${scopeId}/claims/received`, { debtorMembershipId: from, amountPaise, method: 'CASH' });
      expect((await received(a, '50001')).status).toBe(422);
      expect((await received(b, '100', m[0])).status).toBeGreaterThanOrEqual(400);
      expect((await received(a, '20000')).status).toBe(201);
      expect((await received(a, '30000')).status).toBe(201);
      expect((await received(a, '1')).status).toBe(422);
      const bal = (await as(a).get(`/scopes/${scopeId}/balances`)).body as Json;
      expect(bal.members.find((x: Json) => x.membershipId === m[1]).netPaise).toBe('0');
    });

    it('confirm and reject: only the receiver; rejecting needs a reason of 1–500 characters', async () => {
      const { a, b, scopeId, m } = await owes500();
      const c = (await as(b).post(`/scopes/${scopeId}/claims`, { creditorMembershipId: m[0], amountPaise: '100', method: 'UPI' }).expect(201)).body as Json;
      expect((await as(b).post(`/claims/${c.claimId}/confirm`, { expectedRevision: 1 })).status).toBe(403);
      expect((await as(a).post(`/claims/${c.claimId}/reject`, { expectedRevision: 1 })).status).toBe(400);
      expect((await as(a).post(`/claims/${c.claimId}/reject`, { expectedRevision: 1, reason: '' })).status).toBe(400);
      expect((await as(a).post(`/claims/${c.claimId}/reject`, { expectedRevision: 1, reason: 'r'.repeat(501) })).status).toBe(400);
      expect((await as(a).post(`/claims/${c.claimId}/reject`, { expectedRevision: 1, reason: 'r'.repeat(500) })).status).toBe(200);
      // A rejected claim cannot then be confirmed.
      const late = await as(a).post(`/claims/${c.claimId}/confirm`, { expectedRevision: 2 });
      expect([409, 422]).toContain(late.status);
      expect(await prisma.ledgerEvent.count({ where: { claimId: c.claimId } })).toBe(0);
    });
  });

  describe('groups and profile', () => {
    it('group name: 1 and 80 characters accepted; blank, 81 and unknown types refused', async () => {
      const u = await makeUser(prisma, 'Owner');
      const create = (o: Json) => as(u).post('/groups', { name: 'Flat', groupType: 'FLAT', ...o });
      expect((await create({ name: 'F' })).status).toBe(201);
      expect((await create({ name: 'x'.repeat(80) })).status).toBe(201);
      expect((await create({ name: 'x'.repeat(81) })).status).toBe(400);
      expect((await create({ name: '' })).status).toBe(400);
      expect((await create({ groupType: 'PARTY' })).status).toBe(400);
    });

    it('UPI ID: real formats accepted; malformed ones refused', async () => {
      const u = await makeUser(prisma, 'Payee');
      for (const ok of ['asha@okaxis', 'asha.k-99@ybl', 'ab@paytm']) {
        expect((await as(u).patch('/me', { upiId: ok })).status, ok).toBe(200);
      }
      for (const bad of ['asha', '@okaxis', 'asha@', 'a@okaxis', 'asha @okaxis', 'asha@ok axis', 'asha@9bank', 'asha@@ybl']) {
        expect((await as(u).patch('/me', { upiId: bad })).status, bad).toBe(400);
      }
      expect((await as(u).get('/me')).body.upiId).toBe('ab@paytm');
    });

    it('display name: 1 and 80 characters accepted; blank and 81 refused', async () => {
      const u = await makeUser(prisma, 'Name');
      expect((await as(u).patch('/me', { displayName: 'A' })).status).toBe(200);
      expect((await as(u).patch('/me', { displayName: 'x'.repeat(80) })).status).toBe(200);
      expect((await as(u).patch('/me', { displayName: 'x'.repeat(81) })).status).toBe(400);
      expect((await as(u).patch('/me', { displayName: '' })).status).toBe(400);
    });
  });

  describe('personal records', () => {
    it('amount, kind, title and date boundaries', async () => {
      const u = await makeUser(prisma, 'Saver');
      const add = (o: Json) => as(u).post('/personal/entries', {
        kind: 'EXPENSE', title: 'Groceries', amountPaise: '25000', categoryId: food, entryDate: istDate(), allowDuplicate: true, ...o,
      });
      expect((await add({ amountPaise: '1' })).status).toBe(201);
      expect((await add({ kind: 'INCOME', categoryId: salary, amountPaise: '100000000' })).status).toBe(201);
      for (const bad of ['0', '-1', '1.5', '100000001']) expect((await add({ amountPaise: bad })).status, bad).toBeGreaterThanOrEqual(400);
      expect((await add({ kind: 'REFUND' })).status).toBe(400);
      expect((await add({ title: 'x'.repeat(121) })).status).toBe(400);
      expect((await add({ entryDate: istDate(2) })).status).toBeGreaterThanOrEqual(400);
      expect(await prisma.personalEntry.count({ where: { ownerId: u.id } })).toBe(2);
    });
  });
});
