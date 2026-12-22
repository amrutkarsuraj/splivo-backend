/**
 * Step 6: private records (BR-44), review-first recurrence (BR-40 – BR-43),
 * flatmate/group reports (BR-45) and CSV exports (BR-46), over HTTP against
 * a real PostgreSQL engine, with the worker steps run directly.
 */
import type { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { addDays, localToday } from '../src/common/dates/local-date.js';
import type { PrismaService } from '../src/common/prisma/prisma.service.js';
import { OBJECT_STORAGE, type ObjectStorage } from '../src/common/storage/object-storage.js';
import { generateDueDrafts } from '../src/modules/recurring/occurrence-generator.js';
import { JobHandlers } from '../src/worker/job-handlers.js';
import { JobRunner } from '../src/worker/job-runner.js';
import { OutboxDispatcher } from '../src/worker/outbox-dispatcher.js';
import type { PushResult, PushSender } from '../src/worker/push-sender.js';
import { createTestApp, makeUser } from './db/harness.js';

type User = Awaited<ReturnType<typeof makeUser>>;
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(500, 3)]);
const TZ = 'Asia/Kolkata';
const today = () => localToday(TZ);
/** A moment `days` days ahead, so the worker sees later local dates. */
const ahead = (days: number) => new Date(Date.now() + days * 86_400_000);

class NoPush implements PushSender {
  async send(): Promise<PushResult> {
    return { ok: true };
  }
}

describe('step 6: personal, recurring, reports, CSV (HTTP + DB)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let food: string;
  let rent: string;
  let salary: string;
  let dispatcher: OutboxDispatcher;
  let runner: JobRunner;

  const as = (u: User) => {
    const http = request(app.getHttpServer());
    const auth = (r: request.Test) => r.set('Authorization', `Bearer ${u.token}`).set('X-Device-Id', `dev-${u.id.slice(0, 8)}`);
    return {
      get: (p: string) => auth(http.get(`/v1${p}`)),
      post: (p: string, body: object = {}, key: string | null = randomUUID()) =>
        auth(http.post(`/v1${p}`)).set(key === null ? {} : { 'Idempotency-Key': key }).send(body),
      patch: (p: string, body: object) => auth(http.patch(`/v1${p}`)).send(body),
      del: (p: string, body: object = {}) => auth(http.delete(`/v1${p}`)).send(body),
    };
  };

  async function group(owner: User, others: User[]) {
    const g = (await as(owner).post('/groups', { name: 'Flat 302', groupType: 'FLAT' }).expect(201)).body as Json;
    const inv = (await as(owner).post(`/groups/${g.scopeId}/invites`, {}, null).expect(201)).body as Json;
    for (const u of others) await as(u).post('/invites/accept', { token: inv.token }, null).expect(200);
    const ids: string[] = [];
    for (const u of [owner, ...others]) {
      ids.push((await prisma.membership.findUniqueOrThrow({ where: { scopeId_userId: { scopeId: g.scopeId, userId: u.id } } })).id);
    }
    return { scopeId: g.scopeId as string, m: ids };
  }

  const sharedTemplate = (payer: string, members: string[], amountPaise = '3200000', title = 'Rent') => ({
    title, amountPaise, categoryId: rent, splitMethod: 'EQUAL',
    payers: [{ membershipId: payer, paidPaise: amountPaise }], participants: members.map((membershipId) => ({ membershipId })),
  });

  const expense = (u: User, scopeId: string, payer: string, members: string[], paise: string, title = 'Groceries', date = '2026-12-20') =>
    as(u).post(`/scopes/${scopeId}/expenses`, {
      title, amountPaise: paise, expenseDate: date, categoryId: food, splitMethod: 'EQUAL',
      payers: [{ membershipId: payer, paidPaise: paise }], participants: members.map((membershipId) => ({ membershipId })),
    }).expect(201);

  async function work() {
    await dispatcher.dispatch(500);
    while ((await runner.runBatch(50)) > 0) { /* drain */ }
  }

  beforeAll(async () => {
    process.env.STORAGE_LOCAL_DIR = mkdtempSync(join(tmpdir(), 'splivo-storage-'));
    ({ app, prisma } = await createTestApp());
    food = (await prisma.category.findUniqueOrThrow({ where: { code: 'food' } })).id;
    rent = (await prisma.category.findUniqueOrThrow({ where: { code: 'rent' } })).id;
    salary = (await prisma.category.findUniqueOrThrow({ where: { code: 'salary' } })).id;
    dispatcher = new OutboxDispatcher(prisma);
    runner = new JobRunner(prisma, new JobHandlers(prisma, new NoPush(), app.get<ObjectStorage>(OBJECT_STORAGE)));
    await work();
  });

  afterAll(async () => {
    expect(await prisma.$queryRaw<unknown[]>`SELECT * FROM balance_mismatches`).toEqual([]);
    await app.close();
  });

  describe('personal records (BR-44, M30 – M32)', () => {
    it('owner-only CRUD, duplicate warning, idempotent save; others get 404 (T27)', async () => {
      const [a, eve] = await Promise.all([makeUser(prisma, 'Asha'), makeUser(prisma, 'Eve')]);
      const body = { kind: 'EXPENSE', title: 'Coffee', amountPaise: '25000', categoryId: food, entryDate: '2026-12-21' };
      const key = randomUUID();
      const e = (await as(a).post('/personal/entries', body, key).expect(201)).body;
      expect(e).toMatchObject({ kind: 'EXPENSE', amountPaise: '25000', revision: 1, entryDate: '2026-12-21' });
      expect((await as(a).post('/personal/entries', body, key).expect(201)).body.entryId).toBe(e.entryId); // retry

      const dup = (await as(a).post('/personal/entries', { ...body, title: 'coffee' }).expect(409)).body;
      expect(dup).toMatchObject({ code: 'POSSIBLE_DUPLICATE', existingEntryId: e.entryId });
      await as(a).post('/personal/entries', { ...body, allowDuplicate: true }).expect(201);

      for (const call of [as(eve).get(`/personal/entries/${e.entryId}`), as(eve).del(`/personal/entries/${e.entryId}`),
        as(eve).patch(`/personal/entries/${e.entryId}`, { ...body, expectedRevision: 1 })]) {
        expect((await call.expect(404)).body.code).toBe('ENTRY_NOT_FOUND');
      }
      expect((await as(eve).get('/personal/entries').expect(200)).body.items).toEqual([]);

      await as(a).post('/personal/entries', { ...body, entryDate: addDays(today(), 1) }).expect(422);
      await as(a).post('/personal/entries', { ...body, categoryId: rent, kind: 'INCOME', amountPaise: '0' }).expect(422);

      const upd = (await as(a).patch(`/personal/entries/${e.entryId}`, { ...body, amountPaise: '30000', expectedRevision: 1 }).expect(200)).body;
      expect(upd).toMatchObject({ amountPaise: '30000', revision: 2 });
      expect((await as(a).patch(`/personal/entries/${e.entryId}`, { ...body, expectedRevision: 1 }).expect(409)).body.code).toBe('REVISION_CONFLICT');
      await as(a).del(`/personal/entries/${e.entryId}`).expect(200);
      await as(a).get(`/personal/entries/${e.entryId}`).expect(404);
      expect((await as(a).get('/personal/entries').expect(200)).body.items).toHaveLength(1);
      // No shared ledger posting, ever.
      expect(await prisma.ledgerEvent.count({ where: { actorUserId: a.id } })).toBe(0);
    });

    it('net = income − private spend; the shared view adds only my share, not group totals or repayments', async () => {
      const [a, b] = await Promise.all([makeUser(prisma, 'Asha'), makeUser(prisma, 'Bharat')]);
      await as(a).post('/personal/entries', { kind: 'INCOME', title: 'Salary', amountPaise: '5000000', categoryId: salary, entryDate: '2026-12-01' }).expect(201);
      await as(a).post('/personal/entries', { kind: 'EXPENSE', title: 'Books', amountPaise: '120000', categoryId: food, entryDate: '2026-12-02' }).expect(201);
      await as(a).post('/personal/entries', { kind: 'EXPENSE', title: 'Old', amountPaise: '999', categoryId: food, entryDate: '2026-11-02' }).expect(201);
      const { scopeId, m } = await group(a, [b]);
      await expense(a, scopeId, m[0], m, '200000'); // A's share 1,000
      const c = (await as(b).post(`/scopes/${scopeId}/claims`, { creditorMembershipId: m[0], amountPaise: '50000', method: 'CASH' }).expect(201)).body;
      await as(a).post(`/claims/${c.claimId}/confirm`, { expectedRevision: 1 }).expect(200);

      const s = (await as(a).get('/personal/summary?from=2026-12-01&to=2026-12-31&includeShared=true').expect(200)).body;
      expect(s).toMatchObject({ incomePaise: '5000000', expensePaise: '120000', netPaise: '4880000', entryCount: 2 });
      expect(s.shared).toMatchObject({ sharePaise: '100000', totalCostPaise: '220000' });
      expect(s.byMonth).toEqual([{ month: '2026-12', incomePaise: '5000000', expensePaise: '120000', netPaise: '4880000' }]);
      expect((await as(b).get('/personal/summary?from=2026-12-01&to=2026-12-31').expect(200)).body).toMatchObject({ entryCount: 0, shared: null });
      await as(a).get('/personal/summary?from=2026-12-31&to=2026-12-01').expect(422);
    });

    it('private receipts: owner can attach and read; nobody else can', async () => {
      const [a, eve] = await Promise.all([makeUser(prisma, 'Asha'), makeUser(prisma, 'Eve')]);
      const e = (await as(a).post('/personal/entries', { kind: 'EXPENSE', title: 'Shoes', amountPaise: '300000', categoryId: food, entryDate: '2026-12-20' }).expect(201)).body;
      const staged = (await as(a).post('/attachments', { purpose: 'RECEIPT', mimeType: 'image/jpeg', byteSize: JPEG.length }, null).expect(201)).body;
      await request(app.getHttpServer()).put(staged.upload.url).set(staged.upload.headers).send(JPEG).expect(200);
      await as(a).post(`/attachments/${staged.attachmentId}/finalize`, {}, null).expect(200);
      await as(eve).post(`/personal/entries/${e.entryId}/receipts`, { attachmentId: staged.attachmentId }, null).expect(404);
      expect((await as(a).post(`/personal/entries/${e.entryId}/receipts`, { attachmentId: staged.attachmentId }, null).expect(200)).body.items).toHaveLength(1);
      expect((await as(a).get(`/personal/entries/${e.entryId}`).expect(200)).body.receiptCount).toBe(1);
      await as(a).get(`/attachments/${staged.attachmentId}/url`).expect(200);
      await as(eve).get(`/attachments/${staged.attachmentId}/url`).expect(404);
      await as(eve).get(`/personal/entries/${e.entryId}/receipts`).expect(404);
      await as(a).del(`/personal/entries/${e.entryId}`).expect(200);
      await as(a).get(`/attachments/${staged.attachmentId}/url`).expect(404);
    });
  });

  describe('recurring (BR-40 – BR-43, M33 – M35)', () => {
    it('personal: drafts only, one per missed date, exactly once; posting goes through the normal path', async () => {
      const a = await makeUser(prisma, 'Asha');
      const start = today();
      const s = (await as(a).post('/schedules', {
        kind: 'PERSONAL', frequency: 'WEEKLY', startDate: start,
        personal: { kind: 'EXPENSE', title: 'Milk', amountPaise: '42000', categoryId: food },
      }).expect(201)).body;
      expect(s).toMatchObject({ status: 'ACTIVE', nextDate: start, canManage: true, drafts: [] });
      expect(s.upcoming).toEqual([0, 7, 14, 21, 28].map((d) => addDays(start, d)));
      await as(a).post('/schedules', { kind: 'PERSONAL', frequency: 'DAILY', startDate: addDays(start, -1),
        personal: { kind: 'EXPENSE', title: 'x', amountPaise: '1', categoryId: food } }).expect(422);

      // The worker was down for three weeks: one draft per missed week, none posted.
      await generateDueDrafts(prisma, ahead(15));
      await generateDueDrafts(prisma, ahead(15)); // retry: same drafts
      const d = (await as(a).get(`/schedules/${s.scheduleId}`).expect(200)).body;
      expect(d.drafts.map((o: Json) => o.localDate)).toEqual([start, addDays(start, 7), addDays(start, 14)]);
      expect(d.nextDate).toBe(addDays(start, 21));
      expect(await prisma.personalEntry.count({ where: { ownerId: a.id } })).toBe(0);

      const key = randomUUID();
      const posted = (await as(a).post(`/occurrences/${d.drafts[0].occurrenceId}/post`, {}, key).expect(200)).body;
      expect(posted.entry).toMatchObject({ title: 'Milk', amountPaise: '42000', entryDate: start });
      expect((await as(a).post(`/occurrences/${d.drafts[0].occurrenceId}/post`, {}, key).expect(200)).body.entry.entryId).toBe(posted.entry.entryId);
      expect((await as(a).post(`/occurrences/${d.drafts[0].occurrenceId}/post`, {}).expect(422)).body.code).toBe('ALREADY_POSTED');
      await as(a).post(`/occurrences/${d.drafts[1].occurrenceId}/skip`, {}, null).expect(200);
      expect(await prisma.personalEntry.count({ where: { ownerId: a.id } })).toBe(1);

      // Notifications for due drafts go only to the owner.
      await work();
      expect(await prisma.notification.count({ where: { userId: a.id, kind: 'RECURRING_DUE' } })).toBeGreaterThan(0);

      // Pause stops generation; resume picks the next future date.
      await as(a).post(`/schedules/${s.scheduleId}/pause`, {}, null).expect(200);
      // Count this schedule's drafts only: other suites share the database.
      const drafts = () => prisma.occurrence.count({ where: { scheduleId: s.scheduleId } });
      const pausedCount = await drafts();
      await generateDueDrafts(prisma, ahead(40));
      expect(await drafts()).toBe(pausedCount);
      const r = (await as(a).post(`/schedules/${s.scheduleId}/resume`, {}, null).expect(200)).body;
      expect(r.status).toBe('ACTIVE');
      expect(r.nextDate > today()).toBe(true);
      const eve = await makeUser(prisma, 'Eve');
      await as(eve).get(`/schedules/${s.scheduleId}`).expect(404);
      expect((await as(eve).get('/schedules').expect(200)).body.items).toEqual([]);
    });

    it('shared: members see it, posting creates the expense, edits affect future drafts only, stale edits are rejected', async () => {
      const [a, b, c] = await Promise.all(['Asha', 'Bharat', 'Chetan'].map((n) => makeUser(prisma, n)));
      const { scopeId, m } = await group(a, [b, c]);
      const s = (await as(a).post('/schedules', {
        kind: 'SHARED', scopeId, frequency: 'MONTHLY', startDate: today(), shared: sharedTemplate(m[0], m, '3000000'),
      }).expect(201)).body;
      expect(s.template.participants.map((p: Json) => p.displayName)).toEqual(['Asha', 'Bharat', 'Chetan']);
      expect((await as(b).get(`/schedules?scopeId=${scopeId}`).expect(200)).body.items).toHaveLength(1);
      expect((await as(b).get(`/schedules/${s.scheduleId}`).expect(200)).body.canManage).toBe(false);
      expect((await as(b).post(`/schedules/${s.scheduleId}/pause`, {}, null).expect(403)).body.code).toBe('NOT_SCHEDULE_MANAGER');

      await generateDueDrafts(prisma, ahead(1));
      const draft = (await as(a).get(`/schedules/${s.scheduleId}`).expect(200)).body.drafts[0];
      expect(draft).toMatchObject({ localDate: today(), amountPaise: '3000000', outdated: false });
      expect(await prisma.expense.count({ where: { scopeId } })).toBe(0); // review-first

      const edited = (await as(a).patch(`/schedules/${s.scheduleId}`, { expectedRevision: 1, shared: sharedTemplate(m[0], m, '3300000') }).expect(200)).body;
      expect(edited.revision).toBe(2);
      expect((await as(a).patch(`/schedules/${s.scheduleId}`, { expectedRevision: 1, endDate: null }).expect(409)).body.code).toBe('REVISION_CONFLICT');
      const stillOld = (await as(a).get(`/schedules/${s.scheduleId}`).expect(200)).body.drafts[0];
      expect(stillOld).toMatchObject({ amountPaise: '3000000', outdated: true });

      const posted = (await as(a).post(`/occurrences/${draft.occurrenceId}/post`, {}).expect(200)).body;
      expect(posted.expense).toMatchObject({ status: 'ACTIVE', current: { amountPaise: '3000000', expenseDate: today(), title: 'Rent' } });
      const nets = await prisma.scopeBalance.findMany({ where: { scopeId } });
      expect(nets.reduce((x, r) => x + r.netPaise, 0n)).toBe(0n);
      expect(nets.find((r) => r.memberId === m[0])?.netPaise).toBe(2000000n);
    });

    it('BR-43: someone on the template leaves → the schedule pauses and the creator is told; resume needs an edit', async () => {
      const [a, b, c] = await Promise.all(['Asha', 'Bharat', 'Chetan'].map((n) => makeUser(prisma, n)));
      const { scopeId, m } = await group(a, [b, c]);
      const s = (await as(a).post('/schedules', {
        kind: 'SHARED', scopeId, frequency: 'DAILY', startDate: addDays(today(), 1), shared: sharedTemplate(m[0], m, '90000', 'Cook'),
      }).expect(201)).body;
      await as(a).del(`/groups/${scopeId}/members/${m[2]}`, { reason: 'Moved out' }).expect(200);

      await generateDueDrafts(prisma, ahead(3));
      expect(await prisma.occurrence.count({ where: { scheduleId: s.scheduleId } })).toBe(0);
      const paused = (await as(a).get(`/schedules/${s.scheduleId}`).expect(200)).body;
      expect(paused.status).toBe('PAUSED');
      expect(paused.template.participants.find((p: Json) => p.membershipId === m[2]).active).toBe(false);
      await work();
      const note = await prisma.notification.findFirstOrThrow({ where: { userId: a.id, kind: 'SCHEDULE_PAUSED' } });
      expect((note.payload as Json).body).toContain('no longer in the group');

      expect((await as(a).post(`/schedules/${s.scheduleId}/resume`, {}, null).expect(422)).body.code).toBe('MEMBER_NOT_ACTIVE');
      await as(a).patch(`/schedules/${s.scheduleId}`, { expectedRevision: 1, shared: sharedTemplate(m[0], m.slice(0, 2), '90000', 'Cook') }).expect(200);
      expect((await as(a).post(`/schedules/${s.scheduleId}/resume`, {}, null).expect(200)).body.status).toBe('ACTIVE');
    });

    it('end date is inclusive: the schedule ends after its last draft', async () => {
      const a = await makeUser(prisma, 'Asha');
      const s = (await as(a).post('/schedules', {
        kind: 'PERSONAL', frequency: 'DAILY', startDate: today(), endDate: addDays(today(), 2),
        personal: { kind: 'INCOME', title: 'Tips', amountPaise: '10000', categoryId: salary },
      }).expect(201)).body;
      await generateDueDrafts(prisma, ahead(10));
      const d = (await as(a).get(`/schedules/${s.scheduleId}`).expect(200)).body;
      expect(d.drafts).toHaveLength(3);
      expect(d).toMatchObject({ status: 'ENDED', nextDate: null });
    });
  });

  describe('reports (BR-45, M36 – M39)', () => {
    it('T28: ₹1,200 spend and a ₹400 repayment are reported separately; reversed expenses excluded', async () => {
      const [a, b] = await Promise.all([makeUser(prisma, 'Asha'), makeUser(prisma, 'Bharat')]);
      const { scopeId, m } = await group(a, [b]);
      await expense(a, scopeId, m[0], m, '120000', 'Electricity');
      const gone = (await expense(a, scopeId, m[0], m, '50000', 'Mistake')).body;
      await as(a).post(`/expenses/${gone.expenseId}/reverse`, { expectedRevision: 1, reason: 'Duplicate' }).expect(200);
      await expense(a, scopeId, m[0], m, '7000', 'Old', '2026-11-30');
      const c = (await as(b).post(`/scopes/${scopeId}/claims`, { creditorMembershipId: m[0], amountPaise: '40000', method: 'UPI' }).expect(201)).body;
      await as(a).post(`/claims/${c.claimId}/confirm`, { expectedRevision: 1 }).expect(200);

      const r = (await as(b).get(`/reports/scopes/${scopeId}?from=2026-12-01&to=${today()}`).expect(200)).body;
      expect(r).toMatchObject({ totalSpendPaise: '120000', expenseCount: 1, reversedCount: 1, repayments: { totalPaise: '40000', count: 1 } });
      expect(r.byCategory).toEqual([{ category: expect.objectContaining({ code: 'food' }), totalPaise: '120000', count: 1 }]);
      const shares = r.byMember.reduce((x: bigint, row: Json) => x + BigInt(row.sharePaise), 0n);
      expect(shares).toBe(120000n);
      expect(r.mine).toMatchObject({ sharePaise: '60000', paidPaise: '0', outstandingPaise: '-23500' }); // all-time, incl. Nov
      const outsider = await makeUser(prisma, 'Eve');
      await as(outsider).get(`/reports/scopes/${scopeId}?from=2026-12-01&to=2026-12-31`).expect(404);
    });
  });

  describe('CSV exports (BR-46, M40)', () => {
    it('group export: queued → ready, formula-safe, no private rows or UPI references; access re-checked at download', async () => {
      const [a, b, eve] = await Promise.all(['Asha', 'Bharat', 'Eve'].map((n) => makeUser(prisma, n)));
      const { scopeId, m } = await group(a, [b]);
      await expense(a, scopeId, m[0], m, '100000', '=HYPERLINK("http://evil")');
      const c = (await as(b).post(`/scopes/${scopeId}/claims`, {
        creditorMembershipId: m[0], amountPaise: '10000', method: 'UPI', reference: 'UPI-REF-SECRET-123',
      }).expect(201)).body;
      await as(a).post(`/claims/${c.claimId}/confirm`, { expectedRevision: 1 }).expect(200);
      await as(a).post('/personal/entries', { kind: 'EXPENSE', title: 'PRIVATE-NOTE', amountPaise: '100', categoryId: food, entryDate: '2026-12-20' }).expect(201);

      await as(eve).post('/exports', { scopeId, from: '2026-12-01', to: today() }).expect(404);
      const job = (await as(a).post('/exports', { scopeId, from: '2026-12-01', to: today() }).expect(201)).body;
      expect(job).toMatchObject({ status: 'QUEUED', kind: 'GROUP', scopeTitle: 'Flat 302' });
      expect((await as(a).get(`/exports/${job.exportId}/url`).expect(422)).body.code).toBe('EXPORT_NOT_READY');
      await work();
      await work(); // the job's own "ready" event goes out on the next pass
      expect((await as(a).get(`/exports/${job.exportId}`).expect(200)).body.status).toBe('READY');
      await as(b).get(`/exports/${job.exportId}/url`).expect(404); // only the requester

      const link = (await as(a).get(`/exports/${job.exportId}/url`).expect(200)).body;
      expect(link.filename).toMatch(/^splivo-Flat-302-2026-12-01-to-.*\.csv$/);
      const file = await request(app.getHttpServer()).get(link.url).buffer(true).parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (d: Buffer) => chunks.push(d));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      }).expect(200);
      expect(file.headers['content-disposition']).toContain('attachment;');
      const csv = (file.body as Buffer).toString('utf8');
      expect(csv.startsWith('\uFEFFrecord_type,record_id,date,title')).toBe(true);
      expect(csv).toContain(`"'=HYPERLINK(""http://evil"")"`);
      expect(csv).toContain(',1000.00,ACTIVE,EQUAL,');
      expect(csv).toMatch(/SETTLEMENT,[0-9a-f-]+,\d{4}-\d{2}-\d{2},Payment,,100\.00,CONFIRMED,UPI,Bharat,Asha/);
      expect(csv).not.toContain('UPI-REF-SECRET-123');
      expect(csv).not.toContain('PRIVATE-NOTE');
      expect((await as(a).get('/notifications').expect(200)).body.items.some((n: Json) => n.kind === 'EXPORT_READY')).toBe(true);

      // Expired links need a new export; the file is removed.
      await prisma.exportJob.update({ where: { id: job.exportId }, data: { expiresAt: new Date(Date.now() - 1000) } });
      expect((await as(a).get(`/exports/${job.exportId}/url`).expect(410)).body.code).toBe('EXPORT_EXPIRED');
      await new JobHandlers(prisma, new NoPush(), app.get<ObjectStorage>(OBJECT_STORAGE)).expireExports();
      const after = await prisma.exportJob.findUniqueOrThrow({ where: { id: job.exportId }, include: { attachment: true } });
      expect(after.status).toBe('EXPIRED');
      expect(after.attachment?.status).toBe('DELETED');
      // Export files are never readable through the receipt route.
      await as(a).get(`/attachments/${after.attachmentId}/url`).expect(404);
    });

    it('personal export holds only the owner’s records; a removed member cannot download a group export', async () => {
      const [a, b] = await Promise.all([makeUser(prisma, 'Asha'), makeUser(prisma, 'Bharat')]);
      await as(a).post('/personal/entries', { kind: 'INCOME', title: 'Salary', amountPaise: '5000000', categoryId: salary, entryDate: '2026-12-01' }).expect(201);
      await as(b).post('/personal/entries', { kind: 'EXPENSE', title: 'BHARAT-ONLY', amountPaise: '100', categoryId: food, entryDate: '2026-12-01' }).expect(201);
      const mine = (await as(a).post('/exports', { from: '2026-12-01', to: '2026-12-31' }).expect(201)).body;
      expect(mine.kind).toBe('PERSONAL');

      const { scopeId, m } = await group(a, [b]);
      const theirs = (await as(b).post('/exports', { scopeId, from: '2026-12-01', to: today() }).expect(201)).body;
      await work();
      await as(a).del(`/groups/${scopeId}/members/${m[1]}`, { reason: 'Left' }).expect(200);
      expect((await as(b).get(`/exports/${theirs.exportId}/url`).expect(403)).body.code).toBe('ACCESS_REVOKED');

      const link = (await as(a).get(`/exports/${mine.exportId}/url`).expect(200)).body;
      const csv = (await request(app.getHttpServer()).get(link.url).expect(200)).text;
      expect(csv).toContain('INCOME');
      expect(csv).toContain('5000000'.slice(0, 5));
      expect(csv).not.toContain('BHARAT-ONLY');
      await as(a).post('/exports', { from: '2020-01-01', to: '2026-12-31' }).expect(422); // too long
    });
  });
});
