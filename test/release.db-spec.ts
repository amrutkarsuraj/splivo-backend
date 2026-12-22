/**
 * Step 8 integration: one journey across every module, then an access sweep
 * (TDD §9 "test IDOR"): every route that takes a record ID is called by an
 * outsider, a fellow member (for private records) and a consumer token on the
 * staff API. None may succeed or leak the record.
 */
import type { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { addDays, localToday } from '../src/common/dates/local-date.js';
import type { PrismaService } from '../src/common/prisma/prisma.service.js';
import { OBJECT_STORAGE, type ObjectStorage } from '../src/common/storage/object-storage.js';
import { JobHandlers } from '../src/worker/job-handlers.js';
import { JobRunner } from '../src/worker/job-runner.js';
import { OutboxDispatcher } from '../src/worker/outbox-dispatcher.js';
import type { PushResult, PushSender } from '../src/worker/push-sender.js';
import { createTestApp, makeUser } from './db/harness.js';

type User = Awaited<ReturnType<typeof makeUser>>;
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

class CountingPush implements PushSender {
  sent = 0;
  async send(): Promise<PushResult> {
    this.sent++;
    return { ok: true };
  }
}

describe('release integration (HTTP + DB)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let push: CountingPush;
  let dispatcher: OutboxDispatcher;
  let runner: JobRunner;

  const as = (u: User) => {
    const http = request(app.getHttpServer());
    const auth = (r: request.Test) => r.set('Authorization', `Bearer ${u.token}`).set('X-Device-Id', `dev-${u.id.slice(0, 8)}`);
    return {
      get: (p: string) => auth(http.get(`/v1${p}`)),
      post: (p: string, body: object = {}) => auth(http.post(`/v1${p}`)).set('Idempotency-Key', randomUUID()).send(body),
      patch: (p: string, body: object = {}) => auth(http.patch(`/v1${p}`)).send(body),
      put: (p: string, body: object = {}) => auth(http.put(`/v1${p}`)).send(body),
      del: (p: string, body: object = {}) => auth(http.delete(`/v1${p}`)).send(body),
    };
  };

  async function work() {
    await dispatcher.dispatch(500);
    while ((await runner.runBatch(50)) > 0) { /* drain */ }
  }

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    push = new CountingPush();
    dispatcher = new OutboxDispatcher(prisma);
    runner = new JobRunner(prisma, new JobHandlers(prisma, push, app.get<ObjectStorage>(OBJECT_STORAGE)));
  });

  afterAll(async () => {
    expect(await prisma.$queryRaw<unknown[]>`SELECT * FROM balance_mismatches`).toEqual([]);
    await app.close();
  });

  it('journey: group → expense → claim → confirm → dispute → report → export, with balances consistent throughout', async () => {
    const [asha, bharat] = await Promise.all([makeUser(prisma, 'Asha'), makeUser(prisma, 'Bharat')]);
    const food = (await prisma.category.findUniqueOrThrow({ where: { code: 'food' } })).id;
    const g = (await as(asha).post('/groups', { name: 'Goa trip', groupType: 'TRIP' }).expect(201)).body as Json;
    const inv = (await as(asha).post(`/groups/${g.scopeId}/invites`).expect(201)).body as Json;
    await as(bharat).post('/invites/accept', { token: inv.token }).expect(200);
    const m = await prisma.membership.findMany({ where: { scopeId: g.scopeId }, orderBy: { joinedAt: 'asc' } });

    // ₹1,000.01 split equally: the extra paisa goes to one person, never lost.
    const exp = (await as(asha).post(`/scopes/${g.scopeId}/expenses`, {
      title: 'Dinner', amountPaise: '100001', expenseDate: localToday('Asia/Kolkata'), categoryId: food, splitMethod: 'EQUAL',
      payers: [{ membershipId: m[0].id, paidPaise: '100001' }], participants: m.map((x) => ({ membershipId: x.id })),
    }).expect(201)).body as Json;
    const shares = await prisma.expenseShare.findMany({ where: { scopeId: g.scopeId } });
    expect(shares.reduce((a, s) => a + s.sharePaise, 0n)).toBe(100001n);

    const owed = (await as(bharat).get(`/scopes/${g.scopeId}/balances`).expect(200)).body as Json;
    expect(JSON.stringify(owed)).toMatch(/5000[01]/);

    // Bharat pays; only Asha (the receiver) can confirm. No optimistic confirmation.
    const claim = (await as(bharat).post(`/scopes/${g.scopeId}/claims`, { creditorMembershipId: m[0].id, amountPaise: '50000', method: 'UPI' }).expect(201)).body as Json;
    const pending = (await as(bharat).get(`/claims/${claim.claimId}`).expect(200)).body as Json;
    expect(pending.status).toBe('PENDING'); // waiting for the receiver; balances not yet changed
    await as(bharat).post(`/claims/${claim.claimId}/confirm`, { expectedRevision: pending.revision }).expect(403);
    await as(asha).post(`/claims/${claim.claimId}/confirm`, { expectedRevision: pending.revision }).expect(200);

    // Bharat disputes the dinner; balances stay as they are.
    const before = await prisma.scopeBalance.findMany({ where: { scopeId: g.scopeId }, orderBy: { memberId: 'asc' } });
    await as(bharat).post('/disputes', { scopeId: g.scopeId, expenseId: exp.expenseId, reason: 'I left before dessert' }).expect(201);
    expect(await prisma.scopeBalance.findMany({ where: { scopeId: g.scopeId }, orderBy: { memberId: 'asc' } })).toEqual(before);

    const report = (await as(asha).get(`/reports/scopes/${g.scopeId}?from=${addDays(localToday('Asia/Kolkata'), -30)}&to=${localToday('Asia/Kolkata')}`).expect(200)).body as Json;
    expect(report).toMatchObject({ totalSpendPaise: '100001', repayments: { totalPaise: '50000', count: 1 } });

    const job = (await as(asha).post('/exports', { scopeId: g.scopeId, from: addDays(localToday('Asia/Kolkata'), -30), to: localToday('Asia/Kolkata') }).expect(201)).body as Json;
    await work();
    await work();
    expect((await as(asha).get(`/exports/${job.exportId}`).expect(200)).body.status).toBe('READY');

    // Everyone affected was told something; the actor never notifies themself.
    const kinds = await prisma.notification.findMany({ where: { userId: { in: [asha.id, bharat.id] } }, select: { userId: true, kind: true } });
    expect(kinds).toEqual(expect.arrayContaining([
      { userId: bharat.id, kind: 'EXPENSE_CREATED' },
      { userId: asha.id, kind: 'CLAIM_SUBMITTED' },
      { userId: bharat.id, kind: 'CLAIM_CONFIRMED' },
      { userId: asha.id, kind: 'DISPUTE_OPENED' },
      { userId: asha.id, kind: 'EXPORT_READY' },
    ]));
    expect(kinds.some((k) => k.userId === asha.id && k.kind === 'EXPENSE_CREATED')).toBe(false);
  });

  it('access sweep: outsiders get 404 on every record route; members cannot reach each other’s private records', async () => {
    const [asha, bharat, eve] = await Promise.all([makeUser(prisma, 'Asha'), makeUser(prisma, 'Bharat'), makeUser(prisma, 'Eve')]);
    const food = (await prisma.category.findUniqueOrThrow({ where: { code: 'food' } })).id;
    const today = localToday('Asia/Kolkata');
    const g = (await as(asha).post('/groups', { name: 'Secret Flat', groupType: 'FLAT' }).expect(201)).body as Json;
    const scopeId = g.scopeId as string;
    const inv = (await as(asha).post(`/groups/${scopeId}/invites`).expect(201)).body as Json;
    await as(bharat).post('/invites/accept', { token: inv.token }).expect(200);
    const m = await prisma.membership.findMany({ where: { scopeId }, orderBy: { joinedAt: 'asc' } });
    const exp = (await as(asha).post(`/scopes/${scopeId}/expenses`, {
      title: 'Secret rent', amountPaise: '200000', expenseDate: today, categoryId: food, splitMethod: 'EQUAL',
      payers: [{ membershipId: m[0].id, paidPaise: '200000' }], participants: m.map((x) => ({ membershipId: x.id })),
    }).expect(201)).body as Json;
    const claim = (await as(bharat).post(`/scopes/${scopeId}/claims`, { creditorMembershipId: m[0].id, amountPaise: '1000', method: 'CASH' }).expect(201)).body as Json;
    const entry = (await as(asha).post('/personal/entries', { kind: 'EXPENSE', title: 'Secret coffee', amountPaise: '25000', categoryId: food, entryDate: today }).expect(201)).body as Json;
    const sched = (await as(asha).post('/schedules', {
      kind: 'PERSONAL', frequency: 'MONTHLY', startDate: today,
      personal: { kind: 'EXPENSE', title: 'Secret gym', amountPaise: '150000', categoryId: food },
    }).expect(201)).body as Json;
    const exportJob = (await as(asha).post('/exports', { from: addDays(today, -7), to: today }).expect(201)).body as Json;
    const ticket = (await as(asha).post('/support/tickets', { subject: 'Secret question', body: 'Hi', scopeId }).expect(201)).body as Json;
    const note = await prisma.notification.create({
      data: { outboxId: (await prisma.outbox.create({ data: { eventType: 'TEST', dedupeKey: randomUUID(), payload: {} } })).id, userId: asha.id, kind: 'TEST', payload: {} },
    });

    const ids = { scopeId, expenseId: exp.expenseId, claimId: claim.claimId, entryId: entry.entryId, scheduleId: sched.scheduleId, exportId: exportJob.exportId, ticketId: ticket.id, membershipId: m[1].id, inviteId: inv.id, notificationId: note.id };
    const shared: [string, string, object?][] = [
      ['get', `/scopes/${ids.scopeId}`],
      ['get', `/scopes/${ids.scopeId}/balances`],
      ['get', `/scopes/${ids.scopeId}/expenses`],
      ['get', `/scopes/${ids.scopeId}/claims`],
      ['get', `/scopes/${ids.scopeId}/settle-options`],
      ['get', `/groups/${ids.scopeId}`],
      ['get', `/groups/${ids.scopeId}/invites`],
      ['get', `/reports/scopes/${ids.scopeId}?from=${today}&to=${today}`],
      ['get', `/expenses/${ids.expenseId}`],
      ['get', `/expenses/${ids.expenseId}/receipts`],
      ['get', `/claims/${ids.claimId}`],
      ['get', `/schedules?scopeId=${ids.scopeId}`],
      ['patch', `/groups/${ids.scopeId}`, { name: 'Hacked' }],
      ['patch', `/expenses/${ids.expenseId}`, { title: 'Hacked', expectedRevision: 1, reason: 'hack' }],
      ['post', `/scopes/${ids.scopeId}/expenses`, { title: 'x', amountPaise: '100', expenseDate: today, categoryId: food, splitMethod: 'EQUAL', payers: [{ membershipId: m[0].id, paidPaise: '100' }], participants: [{ membershipId: m[0].id }] }],
      ['post', `/scopes/${ids.scopeId}/expenses/preview`, { amountPaise: '100', splitMethod: 'EQUAL', participants: [{ membershipId: m[0].id }] }],
      ['post', `/expenses/${ids.expenseId}/reverse`, { expectedRevision: 1, reason: 'hack' }],
      ['post', `/scopes/${ids.scopeId}/claims`, { creditorMembershipId: m[0].id, amountPaise: '100', method: 'CASH' }],
      ['post', `/claims/${ids.claimId}/confirm`, { expectedRevision: 1 }],
      ['post', `/claims/${ids.claimId}/cancel`, { expectedRevision: 1 }],
      ['post', `/scopes/${ids.scopeId}/reminders`, { debtorMembershipId: m[1].id }],
      ['post', `/groups/${ids.scopeId}/invites`],
      ['post', `/groups/${ids.scopeId}/leave`],
      ['post', `/groups/${ids.scopeId}/archive`],
      ['post', `/groups/${ids.scopeId}/members/${ids.membershipId}/role`, { role: 'ADMIN' }],
      ['del', `/groups/${ids.scopeId}/members/${ids.membershipId}`],
      ['post', `/invites/${ids.inviteId}/revoke`],
      ['post', '/exports', { scopeId: ids.scopeId, from: today, to: today }],
      ['post', '/disputes', { scopeId: ids.scopeId, expenseId: ids.expenseId, reason: 'not mine at all' }],
      ['post', '/support/tickets', { subject: 'Peek', body: 'x', scopeId: ids.scopeId }],
    ];
    const privateRoutes: [string, string, object?][] = [
      ['get', `/personal/entries/${ids.entryId}`],
      ['get', `/personal/entries/${ids.entryId}/receipts`],
      ['patch', `/personal/entries/${ids.entryId}`, { kind: 'EXPENSE', title: 'x', amountPaise: '1', categoryId: food, entryDate: today, expectedRevision: 1 }],
      ['del', `/personal/entries/${ids.entryId}`],
      ['get', `/schedules/${ids.scheduleId}`],
      ['patch', `/schedules/${ids.scheduleId}`, { expectedRevision: 1 }],
      ['post', `/schedules/${ids.scheduleId}/pause`, { expectedRevision: 1 }],
      ['post', `/schedules/${ids.scheduleId}/end`, { expectedRevision: 1 }],
      ['get', `/exports/${ids.exportId}`],
      ['get', `/exports/${ids.exportId}/url`],
      ['get', `/support/tickets/${ids.ticketId}`],
      ['post', `/support/tickets/${ids.ticketId}/messages`, { body: 'x' }],
      ['post', `/notifications/${ids.notificationId}/read`],
    ];

    const leaks: string[] = [];
    const check = async (who: User, routes: [string, string, object?][], label: string) => {
      for (const [method, path, body] of routes) {
        const api = as(who) as unknown as Record<string, (p: string, b?: object) => request.Test>;
        const res = await api[method](path, body);
        const text = JSON.stringify(res.body);
        if (res.status < 400 || res.status === 500 || /Secret (rent|coffee|gym|question|Flat)/.test(text)) {
          leaks.push(`${label} ${method.toUpperCase()} ${path} → ${res.status} ${text.slice(0, 120)}`);
        }
      }
    };
    await check(eve, [...shared, ...privateRoutes], 'outsider');
    await check(bharat, privateRoutes, 'member');
    expect(leaks).toEqual([]);

    // Consumer identities never reach the staff API, whatever the path.
    for (const p of ['/admin/dashboard', `/admin/users/${asha.id}`, `/admin/tickets/${ids.ticketId}`, '/admin/audit']) {
      expect((await as(asha).get(p)).status).toBe(401);
    }

    // Nothing above changed anything.
    expect((await as(asha).get(`/expenses/${ids.expenseId}`).expect(200)).body).toMatchObject({ revision: 1, current: { title: 'Secret rent', versionNo: 1 } });
    expect(await prisma.membership.count({ where: { scopeId, status: 'ACTIVE' } })).toBe(2);
    await as(asha).get(`/personal/entries/${ids.entryId}`).expect(200);
  });
});
