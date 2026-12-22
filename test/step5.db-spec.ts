/**
 * Step 5: receipts, sync feed, notifications / push worker, claim aging (BR-31)
 * and reminders (M42), over HTTP against a real PostgreSQL engine. The worker
 * classes run against the same database with a fake push sender.
 */
import type { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import type { PrismaService } from '../src/common/prisma/prisma.service.js';
import { OBJECT_STORAGE, type ObjectStorage } from '../src/common/storage/object-storage.js';
import { JobHandlers, inQuietHours } from '../src/worker/job-handlers.js';
import { JobRunner, backoffSeconds } from '../src/worker/job-runner.js';
import { OutboxDispatcher } from '../src/worker/outbox-dispatcher.js';
import type { PushMessage, PushResult, PushSender } from '../src/worker/push-sender.js';
import { createTestApp, makeUser } from './db/harness.js';

type User = Awaited<ReturnType<typeof makeUser>>;
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(1020, 7)]);

class FakePush implements PushSender {
  sent: PushMessage[] = [];
  next: PushResult = { ok: true };
  async send(msg: PushMessage): Promise<PushResult> {
    this.sent.push(msg);
    return this.next;
  }
}

describe('step 5: receipts, sync, notifications (HTTP + DB)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let food: string;
  let push: FakePush;
  let dispatcher: OutboxDispatcher;
  let handlers: JobHandlers;
  let runner: JobRunner;

  const as = (u: User, device = `dev-${u.id.slice(0, 8)}`) => {
    const http = request(app.getHttpServer());
    const auth = (r: request.Test) => r.set('Authorization', `Bearer ${u.token}`).set('X-Device-Id', device);
    return {
      get: (p: string) => auth(http.get(`/v1${p}`)),
      post: (p: string, body: object = {}, key: string | null = randomUUID()) =>
        auth(http.post(`/v1${p}`)).set(key === null ? {} : { 'Idempotency-Key': key }).send(body),
      patch: (p: string, body: object, key = randomUUID()) => auth(http.patch(`/v1${p}`)).set('Idempotency-Key', key).send(body),
      del: (p: string) => auth(http.delete(`/v1${p}`)),
    };
  };
  const raw = () => request(app.getHttpServer());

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

  const addExpense = (u: User, scopeId: string, payer: string, members: string[], paise = '200000') =>
    as(u).post(`/scopes/${scopeId}/expenses`, {
      title: 'Groceries', amountPaise: paise, expenseDate: '2026-12-20', categoryId: food, splitMethod: 'EQUAL',
      payers: [{ membershipId: payer, paidPaise: paise }], participants: members.map((membershipId) => ({ membershipId })),
    }).expect(201);

  async function uploadReceipt(u: User, scopeId: string, bytes = JPEG, mimeType = 'image/jpeg') {
    const staged = (await as(u).post('/attachments', { purpose: 'RECEIPT', scopeId, mimeType, byteSize: bytes.length }, null).expect(201)).body;
    expect(staged.upload.url.startsWith('/v1/dev-storage/r/')).toBe(true);
    await raw().put(staged.upload.url).set(staged.upload.headers).send(bytes).expect(200);
    return staged.attachmentId as string;
  }

  /** Drain the outbox and run every due job, as the worker loop would. */
  async function work() {
    await dispatcher.dispatch(500);
    while ((await runner.runBatch(50)) > 0) { /* keep going */ }
  }

  beforeAll(async () => {
    process.env.STORAGE_LOCAL_DIR = mkdtempSync(join(tmpdir(), 'splivo-storage-'));
    ({ app, prisma } = await createTestApp());
    food = (await prisma.category.findUniqueOrThrow({ where: { code: 'food' } })).id;
    push = new FakePush();
    dispatcher = new OutboxDispatcher(prisma);
    handlers = new JobHandlers(prisma, push, app.get<ObjectStorage>(OBJECT_STORAGE));
    runner = new JobRunner(prisma, handlers);
    // Earlier test files leave outbox rows; start from a drained queue.
    await work();
    push.sent = [];
  });

  afterAll(async () => {
    const drift = await prisma.$queryRaw<unknown[]>`SELECT * FROM balance_mismatches`;
    expect(drift).toEqual([]);
    await app.close();
  });

  describe('receipts (TDD §8)', () => {
    it('stage → signed PUT → finalize → attach → signed read, and outsiders see nothing', async () => {
      const [a, b] = await Promise.all(['Asha', 'Bharat'].map((n) => makeUser(prisma, n)));
      const outsider = await makeUser(prisma, 'Eve');
      const { scopeId, m } = await group(a, [b]);
      const e = (await addExpense(a, scopeId, m[0], m)).body;

      const id = await uploadReceipt(a, scopeId);
      // Not usable until verified.
      expect((await as(a).post(`/expenses/${e.expenseId}/receipts`, { attachmentId: id }, null).expect(422)).body.code).toBe('ATTACHMENT_NOT_USABLE');
      const fin = (await as(a).post(`/attachments/${id}/finalize`, {}, null).expect(200)).body;
      expect(fin).toMatchObject({ status: 'VERIFIED', mimeType: 'image/jpeg', byteSize: JPEG.length });
      await as(a).post(`/attachments/${id}/finalize`, {}, null).expect(200); // idempotent

      const linked = (await as(a).post(`/expenses/${e.expenseId}/receipts`, { attachmentId: id }, null).expect(200)).body;
      expect(linked.items).toHaveLength(1);
      expect((await as(b).get(`/expenses/${e.expenseId}/receipts`).expect(200)).body.items[0]).toMatchObject({ attachmentId: id, isMine: false });

      const { url } = (await as(b).get(`/attachments/${id}/url`).expect(200)).body;
      const img = await raw().get(url).buffer(true).parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      }).expect(200);
      expect(Buffer.compare(img.body as Buffer, JPEG)).toBe(0);

      await as(outsider).get(`/attachments/${id}/url`).expect(404);
      await as(outsider).get(`/expenses/${e.expenseId}/receipts`).expect(404);
      await raw().get(url.replace(/sig=[^&]+/, 'sig=forged')).expect(403);

      // The uploader removes it; reads stop.
      await as(a).del(`/attachments/${id}`).expect(200);
      await as(b).get(`/attachments/${id}/url`).expect(404);
    });

    it('rejects a file whose bytes are not the declared image, and oversize uploads', async () => {
      const a = await makeUser(prisma, 'Asha');
      const b = await makeUser(prisma, 'Bharat');
      const { scopeId } = await group(a, [b]);
      const fake = Buffer.from('<?php echo "not an image"; ?>'.padEnd(200, ' '));
      const id = await uploadReceipt(a, scopeId, fake, 'image/png');
      expect((await as(a).post(`/attachments/${id}/finalize`, {}, null).expect(422)).body.code).toBe('ATTACHMENT_INVALID');
      expect((await prisma.attachment.findUniqueOrThrow({ where: { id } })).status).toBe('QUARANTINED');

      await as(a).post('/attachments', { purpose: 'RECEIPT', scopeId, mimeType: 'image/jpeg', byteSize: 5 * 1024 * 1024 + 1 }, null).expect(400);
      await as(a).post('/attachments', { purpose: 'RECEIPT', scopeId, mimeType: 'image/gif', byteSize: 100 }, null).expect(400);

      // Uploading a different size than was signed is refused by storage.
      const staged = (await as(a).post('/attachments', { purpose: 'RECEIPT', scopeId, mimeType: 'image/jpeg', byteSize: 10 }, null).expect(201)).body;
      await raw().put(staged.upload.url).set(staged.upload.headers).send(JPEG).expect(400);
      // A missing upload cannot be finalized.
      expect((await as(a).post(`/attachments/${staged.attachmentId}/finalize`, {}, null).expect(422)).body.code).toBe('UPLOAD_MISSING');
    });

    it('cleanup removes stale staged uploads', async () => {
      const a = await makeUser(prisma, 'Asha');
      const { scopeId } = await group(a, []);
      const staged = (await as(a).post('/attachments', { purpose: 'RECEIPT', scopeId, mimeType: 'image/jpeg', byteSize: 10 }, null).expect(201)).body;
      await prisma.attachment.update({ where: { id: staged.attachmentId }, data: { expiresAt: new Date(Date.now() - 2 * 3600 * 1000) } });
      expect(await handlers.cleanupAttachments()).toBeGreaterThanOrEqual(1);
      expect((await prisma.attachment.findUniqueOrThrow({ where: { id: staged.attachmentId } })).status).toBe('DELETED');
    });
  });

  describe('sync feed (TDD §7, BR-48)', () => {
    it('first pull loads everything; later pulls carry only what changed, plus tombstones', async () => {
      const [a, b] = await Promise.all(['Asha', 'Bharat'].map((n) => makeUser(prisma, n)));
      const { scopeId, m } = await group(a, [b]);

      let s = (await as(b).get('/sync').expect(200)).body;
      expect(s.reset).toBe(false);
      expect(s.scopes).toEqual([expect.objectContaining({ scopeId, kind: 'GROUP', full: true })]);
      expect(s.user.changes.map((c: Json) => c.type)).toContain('MEMBERSHIP_ADDED');

      s = (await as(b).get(`/sync?cursor=${s.cursor}`).expect(200)).body;
      expect(s.scopes).toEqual([]);
      expect(s.user.changes).toEqual([]);

      await addExpense(a, scopeId, m[0], m);
      s = (await as(b).get(`/sync?cursor=${s.cursor}`).expect(200)).body;
      expect(s.scopes).toHaveLength(1);
      expect(s.scopes[0]).toMatchObject({ scopeId, full: false });
      expect(s.scopes[0].changes.map((c: Json) => c.type)).toEqual(['EXPENSE_CREATED']);

      // B settles up (A confirms) and leaves: the scope becomes a tombstone for B.
      const c = (await as(b).post(`/scopes/${scopeId}/claims`, { creditorMembershipId: m[0], amountPaise: '100000', method: 'CASH' }).expect(201)).body;
      await as(a).post(`/claims/${c.claimId}/confirm`, { expectedRevision: 1 }).expect(200);
      await as(b).post(`/groups/${scopeId}/leave`, {}, null).expect(200);
      s = (await as(b).get(`/sync?cursor=${s.cursor}`).expect(200)).body;
      expect(s.removedScopeIds).toEqual([scopeId]);
      expect(s.user.changes.map((x: Json) => x.type)).toContain('MEMBERSHIP_REMOVED');
    });

    it('an unreadable cursor gets a full snapshot instead of an error', async () => {
      const a = await makeUser(prisma, 'Asha');
      await group(a, []);
      const s = (await as(a).get('/sync?cursor=not-a-cursor').expect(200)).body;
      expect(s.reset).toBe(true);
      expect(s.scopes.every((x: Json) => x.full)).toBe(true);
    });
  });

  describe('notifications and push (TDD §8, BR-47)', () => {
    it('affected members get one inbox entry and one push; the actor gets none; no amounts on the lock screen', async () => {
      const [a, b, c] = await Promise.all(['Asha', 'Bharat', 'Chitra'].map((n) => makeUser(prisma, n)));
      const { scopeId, m } = await group(a, [b, c]);
      await work();
      push.sent = [];
      await as(b).post('/devices', { token: `fcm-token-b-${randomUUID()}`, platform: 'ANDROID' }, null).expect(200);

      // A pays for A and B only: C is not affected.
      const e = (await addExpense(a, scopeId, m[0], [m[0], m[1]], '123456')).body;
      await work();
      await work(); // a second pass must not duplicate anything

      const inbox = (await as(b).get('/notifications').expect(200)).body;
      const mine = inbox.items.filter((n: Json) => n.targetId === e.expenseId);
      expect(mine).toEqual([expect.objectContaining({ kind: 'EXPENSE_CREATED', title: 'Flat 302', body: 'Asha added “Groceries”', route: `/expenses/${e.expenseId}`, readAt: null })]);
      expect((await as(a).get('/notifications')).body.items.filter((n: Json) => n.targetId === e.expenseId)).toEqual([]);
      expect((await as(c).get('/notifications')).body.items.filter((n: Json) => n.targetId === e.expenseId)).toEqual([]);

      const pushes = push.sent.filter((p) => p.data.route === `/expenses/${e.expenseId}`);
      expect(pushes).toHaveLength(1);
      expect(pushes[0].token.startsWith('fcm-token-b-')).toBe(true);
      expect(JSON.stringify(pushes[0])).not.toMatch(/1,?234|123456/);

      // Inbox: read one, then all.
      expect((await as(b).post(`/notifications/${mine[0].notificationId}/read`, {}, null).expect(200)).body.unreadCount).toBeGreaterThanOrEqual(0);
      expect((await as(b).post('/notifications/read-all', {}, null).expect(200)).body.unreadCount).toBe(0);
      await as(a).post(`/notifications/${mine[0].notificationId}/read`, {}, null).expect(404);
    });

    it('settlement events reach the right party; opt-out and quiet hours keep the inbox but skip push', async () => {
      const [a, b] = await Promise.all(['Asha', 'Bharat'].map((n) => makeUser(prisma, n)));
      const { scopeId, m } = await group(a, [b]);
      await addExpense(a, scopeId, m[0], m);
      await as(a).post('/devices', { token: `fcm-token-a-${randomUUID()}`, platform: 'IOS' }, null).expect(200);
      await work();
      push.sent = [];

      const claim = (await as(b).post(`/scopes/${scopeId}/claims`, { creditorMembershipId: m[0], amountPaise: '40000', method: 'UPI' }).expect(201)).body;
      await work();
      expect(push.sent.map((p) => p.body)).toEqual(['Bharat says they paid you. Check and confirm.']);

      // A turns push off: inbox still fills, nothing is pushed.
      await as(a).patch('/me/preferences', { pushEnabled: false }).expect(200);
      await as(b).post(`/claims/${claim.claimId}/cancel`, { expectedRevision: 1 }).expect(200);
      await work();
      expect(push.sent).toHaveLength(1);
      expect((await as(a).get('/notifications')).body.items.map((n: Json) => n.kind)).toContain('CLAIM_CANCELLED');

      // Quiet hours all day long (00:00 → 23:59) also suppress push.
      await as(a).patch('/me/preferences', { pushEnabled: true, quietStart: '00:00', quietEnd: '23:59', timezone: 'Asia/Kolkata' }).expect(200);
      await as(b).post(`/scopes/${scopeId}/claims`, { creditorMembershipId: m[0], amountPaise: '1000', method: 'CASH' }).expect(201);
      await work();
      expect(push.sent).toHaveLength(1);
      await as(a).patch('/me/preferences', { quietStart: '22:00' }).expect(400);
      await as(a).patch('/me/preferences', { timezone: 'Mars/Olympus' }).expect(400);
    });

    it('a permanent FCM error disables the token; a transient one retries with backoff', async () => {
      const [a, b] = await Promise.all(['Asha', 'Bharat'].map((n) => makeUser(prisma, n)));
      const { scopeId, m } = await group(a, [b]);
      await as(b).post('/devices', { token: `fcm-dead-${randomUUID()}`, platform: 'ANDROID' }, null).expect(200);
      await work();

      push.next = { ok: false, permanent: true, error: 'messaging/registration-token-not-registered' };
      await addExpense(a, scopeId, m[0], m);
      await work();
      const tokens = await prisma.deviceToken.findMany({ where: { userId: b.id } });
      expect(tokens.every((t) => t.disabledAt !== null)).toBe(true);

      await as(b, 'phone-2').post('/devices', { token: `fcm-flaky-${randomUUID()}`, platform: 'ANDROID' }, null).expect(200);
      push.next = { ok: false, permanent: false, error: 'messaging/unavailable' };
      await addExpense(a, scopeId, m[0], m, '1000');
      await dispatcher.dispatch(500);
      await runner.runBatch(50);
      const job = await prisma.job.findFirstOrThrow({ where: { kind: 'PUSH_SEND', lastError: { not: null }, status: 'QUEUED' }, orderBy: { createdAt: 'desc' } });
      expect(job.attempts).toBe(1);
      expect(job.availableAt.getTime()).toBeGreaterThan(Date.now());
      push.next = { ok: true };
      expect(backoffSeconds(1)).toBeGreaterThanOrEqual(24);
      expect(backoffSeconds(20)).toBeLessThanOrEqual(4320);
    });

    it('quiet hours wrap past midnight', () => {
      const t = (s: string) => new Date(`1970-01-01T${s}:00.000Z`);
      // 23:30 IST = 18:00 UTC.
      expect(inQuietHours(new Date('2026-12-22T18:00:00Z'), 'Asia/Kolkata', t('22:00'), t('07:00'))).toBe(true);
      expect(inQuietHours(new Date('2026-12-22T06:30:00Z'), 'Asia/Kolkata', t('22:00'), t('07:00'))).toBe(false);
    });

    it('signing out stops pushes to that device', async () => {
      const u = await makeUser(prisma, 'Dev');
      await as(u).post('/devices', { token: `fcm-x-${randomUUID()}`, platform: 'ANDROID' }, null).expect(200);
      expect((await as(u).del('/devices/current').expect(200)).body.disabled).toBe(1);
      expect(await prisma.deviceToken.count({ where: { userId: u.id, disabledAt: null } })).toBe(0);
    });
  });

  describe('BR-31 aging and M42 reminders', () => {
    it('a claim pending 7+ days moves to needs-review and both parties are told', async () => {
      const [a, b] = await Promise.all(['Asha', 'Bharat'].map((n) => makeUser(prisma, n)));
      const { scopeId, m } = await group(a, [b]);
      await addExpense(a, scopeId, m[0], m);
      const c = (await as(b).post(`/scopes/${scopeId}/claims`, { creditorMembershipId: m[0], amountPaise: '40000', method: 'UPI' }).expect(201)).body;
      await prisma.settlementClaim.update({ where: { id: c.claimId }, data: { claimedAt: new Date(Date.now() - 8 * 24 * 3600 * 1000), revision: { increment: 1 } } });

      await handlers.run('CLAIM_AGING', {});
      const d = (await as(b).get(`/claims/${c.claimId}`)).body;
      expect(d.status).toBe('NEEDS_REVIEW');
      expect(d.timeline.at(-1)).toMatchObject({ by: 'Splivo', to: 'NEEDS_REVIEW' });
      await work();
      for (const u of [a, b]) {
        const kinds = (await as(u).get('/notifications')).body.items.filter((n: Json) => n.targetId === c.claimId).map((n: Json) => n.body);
        expect(kinds).toContain('A payment has waited 7 days for confirmation. Check it together.');
      }
    });

    it('only someone owed can remind; once a day; respects opt-out', async () => {
      const [a, b, c] = await Promise.all(['Asha', 'Bharat', 'Chitra'].map((n) => makeUser(prisma, n)));
      const { scopeId, m } = await group(a, [b, c]);
      await addExpense(a, scopeId, m[0], [m[0], m[1]]);

      expect((await as(a).get(`/scopes/${scopeId}/settle-options`)).body.debtors).toEqual([
        expect.objectContaining({ membershipId: m[1], outstandingPaise: '100000' }),
      ]);
      expect((await as(c).post(`/scopes/${scopeId}/reminders`, { debtorMembershipId: m[1] }, null).expect(422)).body.code).toBe('NOTHING_OWED');
      await as(a).post(`/scopes/${scopeId}/reminders`, { debtorMembershipId: m[1] }, null).expect(200);
      expect((await as(a).post(`/scopes/${scopeId}/reminders`, { debtorMembershipId: m[1] }, null).expect(429)).body.code).toBe('REMINDER_LIMIT');
      await work();
      const n = (await as(b).get('/notifications')).body.items.find((x: Json) => x.kind === 'PAYMENT_REMINDER');
      expect(n).toMatchObject({ body: 'Asha sent a reminder to settle up when you can.' });

      await as(c).patch('/me/preferences', { remindersEnabled: false }).expect(200);
      await addExpense(a, scopeId, m[0], [m[0], m[2]]);
      expect((await as(a).post(`/scopes/${scopeId}/reminders`, { debtorMembershipId: m[2] }, null).expect(422)).body.code).toBe('REMINDERS_OFF');
    });
  });
});
