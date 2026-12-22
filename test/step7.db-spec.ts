/**
 * Step 7: staff identity with MFA (A01), admin APIs (A02 – A08), consumer
 * help / disputes (M46) and sessions / data requests (M45), over HTTP against
 * a real PostgreSQL engine.
 */
import type { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { PrismaService } from '../src/common/prisma/prisma.service.js';
import { OBJECT_STORAGE, type ObjectStorage } from '../src/common/storage/object-storage.js';
import { createStaffAccount } from '../src/modules/admin/staff-admin.service.js';
import { totpCode, totpStep } from '../src/modules/admin/staff-crypto.js';
import { JobHandlers } from '../src/worker/job-handlers.js';
import { JobRunner } from '../src/worker/job-runner.js';
import { OutboxDispatcher } from '../src/worker/outbox-dispatcher.js';
import type { PushResult, PushSender } from '../src/worker/push-sender.js';
import { createTestApp, firebaseDeletedUids, fresh, makeUser } from './db/harness.js';

type User = Awaited<ReturnType<typeof makeUser>>;
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

class NoPush implements PushSender {
  async send(): Promise<PushResult> {
    return { ok: true };
  }
}

interface Staff {
  id: string;
  token: string;
  secret: string;
  recovery: string[];
  step: number;
}

describe('step 7: staff, admin APIs, support (HTTP + DB)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let food: string;
  let dispatcher: OutboxDispatcher;
  let runner: JobRunner;
  let admin: Staff;
  let support: Staff;

  const http = () => request(app.getHttpServer());

  const as = (u: User, opts: { device?: string; token?: string } = {}) => {
    const auth = (r: request.Test) =>
      r.set('Authorization', `Bearer ${opts.token ?? u.token}`).set('X-Device-Id', opts.device ?? `dev-${u.id.slice(0, 8)}`);
    return {
      get: (p: string) => auth(http().get(`/v1${p}`)),
      post: (p: string, body: object = {}) => auth(http().post(`/v1${p}`)).set('Idempotency-Key', randomUUID()).send(body),
    };
  };

  const staffApi = (token: string) => ({
    get: (p: string) => http().get(`/v1/admin${p}`).set('Authorization', `Staff ${token}`),
    post: (p: string, body: object = {}) => http().post(`/v1/admin${p}`).set('Authorization', `Staff ${token}`).send(body),
  });
  const st = (s: Staff) => staffApi(s.token);

  /** Each code is accepted once, so every call uses the next 30-second step (±1 is allowed). */
  const nextCode = (s: Staff) => totpCode(s.secret, ++s.step);
  /** Step-up with a single-use recovery code (TOTP steps would run out within one test run). */
  const stepUp = (s: Staff) => st(s).post('/auth/step-up', { recoveryCode: s.recovery.pop()! }).expect(200);

  /** Full first sign-in: password → enrol TOTP → recovery codes → new password. */
  async function onboard(roles: string[]): Promise<Staff & { email: string; password: string }> {
    const email = `staff-${randomUUID().slice(0, 8)}@splivo.test`;
    const { staffId, temporaryPassword } = await createStaffAccount(prisma, email, roles);
    const login = (await http().post('/v1/admin/auth/login').send({ email: email.toUpperCase(), password: temporaryPassword }).expect(200)).body;
    expect(login).toMatchObject({ stage: 'MFA_PENDING', mfaEnrolled: false });
    const setup = (await staffApi(login.token).post('/auth/mfa/setup').expect(200)).body;
    expect(setup.otpauthUrl).toMatch(/^otpauth:\/\/totp\/.*secret=/);
    const s: Staff = { id: staffId, token: login.token, secret: setup.secret, recovery: [], step: totpStep(new Date()) - 2 };
    const verified = (await staffApi(login.token).post('/auth/mfa/verify', { code: nextCode(s) }).expect(200)).body;
    expect(verified.recoveryCodes).toHaveLength(8);
    expect(verified.mustChangePassword).toBe(true);
    s.token = verified.token;
    s.recovery = verified.recoveryCodes;
    const password = `new password ${randomUUID().slice(0, 6)}`;
    await st(s).post('/auth/password', { currentPassword: temporaryPassword, newPassword: password }).expect(200);
    return { ...s, email, password };
  }

  async function group(owner: User, others: User[]) {
    const g = (await as(owner).post('/groups', { name: 'Flat 302', groupType: 'FLAT' }).expect(201)).body as Json;
    const inv = (await as(owner).post(`/groups/${g.scopeId}/invites`).expect(201)).body as Json;
    for (const u of others) await as(u).post('/invites/accept', { token: inv.token }).expect(200);
    const m: string[] = [];
    for (const u of [owner, ...others]) {
      m.push((await prisma.membership.findUniqueOrThrow({ where: { scopeId_userId: { scopeId: g.scopeId, userId: u.id } } })).id);
    }
    return { scopeId: g.scopeId as string, m };
  }

  const expense = (u: User, scopeId: string, payer: string, members: string[], paise: string) =>
    as(u).post(`/scopes/${scopeId}/expenses`, {
      title: 'Groceries', amountPaise: paise, expenseDate: '2026-12-20', categoryId: food, splitMethod: 'EQUAL',
      payers: [{ membershipId: payer, paidPaise: paise }], participants: members.map((membershipId) => ({ membershipId })),
    });

  const balances = (scopeId: string) =>
    prisma.scopeBalance.findMany({ where: { scopeId }, orderBy: { memberId: 'asc' }, select: { memberId: true, netPaise: true } });

  async function work() {
    await dispatcher.dispatch(500);
    while ((await runner.runBatch(50)) > 0) { /* drain */ }
  }

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    food = (await prisma.category.findUniqueOrThrow({ where: { code: 'food' } })).id;
    dispatcher = new OutboxDispatcher(prisma);
    runner = new JobRunner(prisma, new JobHandlers(prisma, new NoPush(), app.get<ObjectStorage>(OBJECT_STORAGE)));
    admin = await onboard(['PLATFORM_ADMIN']);
    support = await onboard(['SUPPORT']);
  });

  afterAll(async () => {
    expect(await prisma.$queryRaw<unknown[]>`SELECT * FROM balance_mismatches`).toEqual([]);
    await app.close();
  });

  describe('A01 staff identity', () => {
    it('separate realm: consumer tokens never reach /admin and staff tokens never reach the app', async () => {
      const u = await makeUser(prisma, 'Asha');
      expect((await http().get('/v1/admin/dashboard').set('Authorization', `Bearer ${u.token}`).expect(401)).body.code).toBe('STAFF_AUTH_REQUIRED');
      await http().get('/v1/me').set('Authorization', `Staff ${admin.token}`).expect(401);
      await http().get('/v1/me').set('Authorization', `Bearer ${admin.token}`).expect(403); // not a consumer identity
      expect((await st(admin).get('/auth/me').expect(200)).body).toMatchObject({ roles: ['PLATFORM_ADMIN'], mfaEnrolled: true, mustChangePassword: false });
      await st(admin).get('/dashboard').expect(200);
    });

    it('MFA is mandatory, codes cannot be replayed, the pre-MFA token dies, and a password change is forced', async () => {
      const email = `ravi-${randomUUID().slice(0, 6)}@splivo.test`;
      const { temporaryPassword } = await createStaffAccount(prisma, email, ['SUPPORT']);
      expect((await http().post('/v1/admin/auth/login').send({ email, password: 'wrong password here' }).expect(401)).body.code).toBe('INVALID_CREDENTIALS');
      expect((await http().post('/v1/admin/auth/login').send({ email: 'nobody@splivo.test', password: 'x' }).expect(401)).body.code).toBe('INVALID_CREDENTIALS');

      const pending = (await http().post('/v1/admin/auth/login').send({ email, password: temporaryPassword }).expect(200)).body.token as string;
      expect((await staffApi(pending).get('/tickets').expect(401)).body.code).toBe('MFA_REQUIRED');
      const { secret } = (await staffApi(pending).post('/auth/mfa/setup').expect(200)).body;
      const step = totpStep(new Date());
      expect((await staffApi(pending).post('/auth/mfa/verify', { code: totpCode(secret, step - 3) }).expect(401)).body.code).toBe('MFA_INVALID');
      const ok = (await staffApi(pending).post('/auth/mfa/verify', { code: totpCode(secret, step) }).expect(200)).body;
      await staffApi(pending).get('/auth/me').expect(401); // token rotated on promotion

      // Forced password change before anything else.
      expect((await staffApi(ok.token).get('/tickets').expect(403)).body.code).toBe('PASSWORD_CHANGE_REQUIRED');
      expect((await staffApi(ok.token).post('/auth/password', { currentPassword: temporaryPassword, newPassword: 'short' }).expect(422)).body.code).toBe('PASSWORD_WEAK');
      await staffApi(ok.token).post('/auth/password', { currentPassword: temporaryPassword, newPassword: 'a much better passphrase' }).expect(200);
      await staffApi(ok.token).get('/tickets').expect(200);

      // A second sign-in: the same TOTP step cannot be used again.
      const again = (await http().post('/v1/admin/auth/login').send({ email, password: 'a much better passphrase' }).expect(200)).body;
      expect(again.mfaEnrolled).toBe(true);
      await staffApi(again.token).post('/auth/mfa/setup').expect(409);
      expect((await staffApi(again.token).post('/auth/mfa/verify', { code: totpCode(secret, step) }).expect(401)).body.code).toBe('MFA_INVALID');
      await staffApi(again.token).post('/auth/mfa/verify', { code: totpCode(secret, step + 1) }).expect(200);

      // Logout ends the session.
      await staffApi(ok.token).post('/auth/logout').expect(200);
      expect((await staffApi(ok.token).get('/auth/me').expect(401)).body.code).toBe('STAFF_SESSION_EXPIRED');
    });

    it('locks the account after five failures and records it in the audit log', async () => {
      const email = `lock-${randomUUID().slice(0, 6)}@splivo.test`;
      const { staffId, temporaryPassword } = await createStaffAccount(prisma, email, ['SUPPORT']);
      for (let i = 0; i < 5; i++) await http().post('/v1/admin/auth/login').send({ email, password: `bad password ${i}` }).expect(401);
      expect((await http().post('/v1/admin/auth/login').send({ email, password: temporaryPassword }).expect(429)).body.code).toBe('ACCOUNT_LOCKED');
      expect(await prisma.auditEntry.count({ where: { staffId, action: 'STAFF_LOCKED_OUT' } })).toBe(1);
      expect(await prisma.auditEntry.count({ where: { staffId, action: 'STAFF_SIGN_IN_FAILED' } })).toBe(4);
    });

    it('roles are enforced server-side, and privileged actions need a recent MFA (step-up)', async () => {
      const u = await makeUser(prisma, 'Bharat');
      expect((await st(support).post(`/users/${u.id}/suspend`, { reason: 'Reported abuse' }).expect(403)).body.code).toBe('PERMISSION_REQUIRED');
      expect((await st(support).get('/flags').expect(403)).body.code).toBe('PERMISSION_REQUIRED');
      await st(support).get('/tickets').expect(200);

      await prisma.staffSession.updateMany({ where: { staffId: admin.id, revokedAt: null }, data: { mfaAt: new Date(Date.now() - 20 * 60_000) } });
      expect((await st(admin).post(`/users/${u.id}/suspend`, { reason: 'Reported abuse' }).expect(403)).body.code).toBe('STEP_UP_REQUIRED');
      await st(admin).post('/auth/step-up', { recoveryCode: admin.recovery[0].toLowerCase() }).expect(200);
      await st(admin).post('/auth/step-up', { recoveryCode: admin.recovery[0] }).expect(401); // single use
      expect((await st(admin).get('/auth/me').expect(200)).body.recoveryCodesLeft).toBe(7);
      await st(admin).post(`/users/${u.id}/suspend`, { reason: 'x' }).expect(400); // a real reason is required
      await st(admin).post(`/users/${u.id}/suspend`, { reason: 'Reported abuse' }).expect(200);
    });
  });

  describe('A03 users', () => {
    it('search by permitted identifiers with masked email; viewing is audited; suspension blocks access without touching debts', async () => {
      const [a, b] = await Promise.all([makeUser(prisma, 'Asha'), makeUser(prisma, 'Bharat')]);
      await prisma.user.update({ where: { id: a.id }, data: { email: `asha.${a.id.slice(0, 6)}@example.com` } });
      const g = await group(a, [b]);
      await expense(a, g.scopeId, g.m[0], g.m, '100000').expect(201);
      const before = await balances(g.scopeId);

      const found = (await st(support).get(`/users?q=${encodeURIComponent(`ASHA.${a.id.slice(0, 6)}@example.com`)}`).expect(200)).body;
      expect(found.items).toEqual([expect.objectContaining({ id: a.id, email: 'a***@example.com' })]);
      expect((await st(support).get('/users?q=Asha').expect(200)).body.items).toEqual([]); // no browsing by name
      const detail = (await st(support).get(`/users/${a.id}`).expect(200)).body;
      expect(detail).toMatchObject({ email: 'a***@example.com', activeGroups: 1 });
      expect(JSON.stringify(detail)).not.toContain('Groceries');
      expect(await prisma.auditEntry.count({ where: { staffId: support.id, action: 'USER_VIEWED', targetId: a.id } })).toBe(1);

      await as(a).post('/auth/bootstrap', {}).expect(200); // a device session to revoke
      await stepUp(admin);
      const res = (await st(admin).post(`/users/${a.id}/suspend`, { reason: 'Account takeover report' }).expect(200)).body;
      expect(res.status).toBe('SUSPENDED');
      expect((await as(a).get('/me').expect(403)).body.code).toBe('ACCOUNT_DISABLED');
      expect(await balances(g.scopeId)).toEqual(before);
      await st(admin).post(`/users/${a.id}/suspend`, { reason: 'Account takeover report' }).expect(422);

      await st(admin).post(`/users/${a.id}/reinstate`, { reason: 'Owner verified by email' }).expect(200);
      expect((await as(a).get('/me').expect(401)).body.code).toBe('SESSION_REVOKED'); // must sign in again
      await as(a, { token: fresh(a.token) }).post('/auth/bootstrap', {}).expect(200);
      await as(a, { token: fresh(a.token) }).get('/me').expect(200);

      const entry = await prisma.auditEntry.findFirstOrThrow({ where: { action: 'USER_SUSPENDED', targetId: a.id } });
      expect(entry).toMatchObject({ staffId: admin.id, reason: 'Account takeover report' });
      await expect(prisma.auditEntry.update({ where: { id: entry.id }, data: { reason: 'edited' } })).rejects.toThrow();
    });
  });

  describe('M46 / A05 disputes and support', () => {
    it('only involved members can dispute; no balance change; staff see a redacted, audited case and record an outcome', async () => {
      const [a, b, c, eve] = await Promise.all([makeUser(prisma, 'Asha'), makeUser(prisma, 'Bharat'), makeUser(prisma, 'Chitra'), makeUser(prisma, 'Eve')]);
      const g = await group(a, [b, c]);
      const exp = (await expense(a, g.scopeId, g.m[0], [g.m[0], g.m[1]], '60000').expect(201)).body;
      const before = await balances(g.scopeId);

      const body = { scopeId: g.scopeId, expenseId: exp.expenseId, reason: 'I was not at this dinner' };
      expect((await as(c).post('/disputes', body).expect(403)).body.code).toBe('NOT_INVOLVED');
      expect((await as(eve).post('/disputes', body).expect(404)).body.code).toBe('SCOPE_NOT_FOUND');
      await as(b).post('/disputes', { ...body, claimId: randomUUID() }).expect(400);
      const d = (await as(b).post('/disputes', body).expect(201)).body;
      expect((await as(a).post('/disputes', { ...body, reason: 'Me too, about this one' }).expect(409)).body.code).toBe('DISPUTE_EXISTS');
      expect(await balances(g.scopeId)).toEqual(before);

      await work();
      const told = await prisma.notification.findMany({ where: { kind: 'DISPUTE_OPENED', outbox: { payload: { path: ['disputeId'], equals: d.disputeId } } } });
      expect(told.map((n) => n.userId)).toEqual([a.id]);

      const queue = (await st(support).get('/tickets?disputes=true').expect(200)).body.items as Json[];
      expect(queue.find((t) => t.id === d.ticketId)).toMatchObject({ dispute: { status: 'OPEN', record: 'expense' } });
      const thread = (await st(support).get(`/tickets/${d.ticketId}`).expect(200)).body;
      expect(thread.messages).toEqual([expect.objectContaining({ from: 'user', body: 'I was not at this dinner' })]);

      await st(support).post(`/tickets/${d.ticketId}/case`, {}).expect(400); // a reason is required
      const caseView = (await st(support).post(`/tickets/${d.ticketId}/case`, { reason: 'Reviewing dispute' }).expect(200)).body;
      expect(caseView.record).toMatchObject({ type: 'expense', current: { amountPaise: '60000', hasNotes: false } });
      expect(caseView.redacted).toContain('payment references');
      expect(await prisma.auditEntry.count({ where: { action: 'CASE_VIEWED', staffId: support.id, targetId: exp.expenseId } })).toBe(1);

      await st(support).post(`/tickets/${d.ticketId}/assign`, {}).expect(200);
      await st(support).post(`/tickets/${d.ticketId}/messages`, { body: 'We are looking into this.' }).expect(201);
      expect((await st(support).post(`/tickets/${d.ticketId}/status`, { status: 'RESOLVED' }).expect(422)).body.code).toBe('DISPUTE_OPEN');
      const out = (await st(support).post(`/tickets/${d.ticketId}/dispute`, { outcome: 'RESOLVED', note: 'Agreed. Asha will edit the bill.' }).expect(200)).body;
      expect(out).toEqual({ status: 'RESOLVED', ledgerChanged: false });
      expect(await balances(g.scopeId)).toEqual(before);

      const mine = (await as(b).get(`/support/tickets/${d.ticketId}`).expect(200)).body;
      expect(mine.status).toBe('RESOLVED');
      expect(mine.messages.map((m: Json) => m.from)).toEqual(['me', 'support', 'support']);
      expect(JSON.stringify(mine)).not.toContain('@splivo.test'); // staff identity never shown
      await as(a).get(`/support/tickets/${d.ticketId}`).expect(404);

      await work();
      expect(await prisma.notification.count({ where: { userId: b.id, kind: 'SUPPORT_REPLY' } })).toBe(1);
      expect(await prisma.notification.count({ where: { kind: 'DISPUTE_RESOLVED', userId: { in: [a.id, b.id] } } })).toBe(2);

      // A reply reopens a resolved ticket.
      await as(b).post(`/support/tickets/${d.ticketId}/messages`, { body: 'Thanks, one more thing' }).expect(201);
      expect((await as(b).get(`/support/tickets/${d.ticketId}`).expect(200)).body.status).toBe('OPEN');
    });

    it('general tickets: members-only scope link, owner-only access, open-ticket limit', async () => {
      const [a, eve] = await Promise.all([makeUser(prisma, 'Asha'), makeUser(prisma, 'Eve')]);
      const g = await group(a, []);
      await as(eve).post('/support/tickets', { subject: 'Help', body: 'Hi', scopeId: g.scopeId }).expect(404);
      const t = (await as(a).post('/support/tickets', { subject: 'Cannot add receipt', body: 'Upload fails', scopeId: g.scopeId }).expect(201)).body;
      await as(eve).get(`/support/tickets/${t.id}`).expect(404);
      await as(eve).post(`/support/tickets/${t.id}/messages`, { body: 'hi' }).expect(404);
      for (let i = 0; i < 4; i++) await as(a).post('/support/tickets', { subject: `Question ${i}`, body: 'Hi' }).expect(201);
      expect((await as(a).post('/support/tickets', { subject: 'One more', body: 'Hi' }).expect(429)).body.code).toBe('TOO_MANY_TICKETS');
      expect((await as(a).get('/support/tickets').expect(200)).body).toHaveLength(5);
    });
  });

  describe('M45 sessions and account requests', () => {
    it('lists and revokes device sessions; a revoked device is refused until it signs in again', async () => {
      const a = await makeUser(prisma, 'Asha');
      const phone = as(a, { device: 'phone-1' });
      const tablet = as(a, { device: 'tablet-1' });
      await phone.post('/auth/bootstrap', {}).expect(200);
      await tablet.post('/auth/bootstrap', {}).expect(200);
      const list = (await phone.get('/me/sessions').expect(200)).body as Json[];
      expect(list).toHaveLength(2);
      const tab = list.find((s) => !s.current)!;
      await phone.post(`/me/sessions/${tab.id}/revoke`).expect(200);
      expect((await tablet.get('/me').expect(401)).body.code).toBe('SESSION_REVOKED');
      await phone.get('/me').expect(200);
      await as(a, { device: 'tablet-1', token: fresh(a.token) }).post('/auth/bootstrap', {}).expect(200);
      await as(a, { device: 'tablet-1', token: fresh(a.token) }).get('/me').expect(200);

      const eve = await makeUser(prisma, 'Eve');
      await as(eve).post(`/me/sessions/${list[0].id}/revoke`).expect(404);
    });

    it('deletion needs a recent sign-in, explains obligations, and is tracked by staff with an audit trail', async () => {
      const [a, b] = await Promise.all([makeUser(prisma, 'Asha'), makeUser(prisma, 'Bharat')]);
      const g = await group(a, [b]);
      await expense(a, g.scopeId, g.m[0], g.m, '50000').expect(201);
      expect((await as(a).get('/me/deletion-check').expect(200)).body).toMatchObject({ outstandingScopes: 1, pendingSettlements: 0 });

      expect((await as(a).post('/me/account-requests', { kind: 'DELETE' }).expect(403)).body.code).toBe('REAUTH_REQUIRED');
      const r = (await as(a, { token: fresh(a.token) }).post('/me/account-requests', { kind: 'DELETE' }).expect(201)).body;
      await as(a, { token: fresh(a.token) }).post('/me/account-requests', { kind: 'DELETE' }).expect(409);
      await as(a).post('/me/account-requests', { kind: 'EXPORT' }).expect(201);

      const queue = (await st(admin).get('/account-requests').expect(200)).body.items as Json[];
      expect(queue.find((x) => x.id === r.id)).toMatchObject({ kind: 'DELETE', status: 'PENDING', user: { id: a.id } });
      await stepUp(admin);
      await st(admin).post(`/account-requests/${r.id}`, { status: 'COMPLETED', reason: 'Skipping review' }).expect(422);
      await st(admin).post(`/account-requests/${r.id}`, { status: 'IN_REVIEW', reason: 'Checking open balances' }).expect(200);
      await work();
      expect(await prisma.notification.count({ where: { userId: a.id, kind: 'ACCOUNT_REQUEST_UPDATED' } })).toBe(1);
      expect((await as(a).get('/me/account-requests').expect(200)).body.find((x: Json) => x.id === r.id).status).toBe('IN_REVIEW');
      // No debt is waived: balances are untouched by the request.
      expect((await balances(g.scopeId)).some((x) => x.netPaise !== 0n)).toBe(true);
    });

    it('completing a deletion erases the person but never waives a debt or orphans a group (BR-38)', async () => {
      const [a, b, c] = await Promise.all([makeUser(prisma, 'Asha'), makeUser(prisma, 'Bharat'), makeUser(prisma, 'Chitra')]);
      const g = await group(a, [b, c]);
      await expense(a, g.scopeId, g.m[0], [g.m[0], g.m[1]], '40000').expect(201); // Bharat owes; Chitra is settled
      await as(c).post('/auth/bootstrap').expect(200);
      await as(c).post('/personal/entries', { kind: 'EXPENSE', title: 'Private', amountPaise: '9900', categoryId: food, entryDate: '2026-12-20' }).expect(201);
      await prisma.user.update({ where: { id: c.id }, data: { email: 'chitra@example.com', upiId: 'chitra@okbank' } });

      const ask = async (u: User) => (await as(u, { token: fresh(u.token) }).post('/me/account-requests', { kind: 'DELETE' }).expect(201)).body.id as string;
      const [ra, rb, rc] = [await ask(a), await ask(b), await ask(c)];
      await stepUp(admin);
      for (const id of [ra, rb, rc]) await st(admin).post(`/account-requests/${id}`, { status: 'IN_REVIEW', reason: 'Checking balances' }).expect(200);

      const complete = (id: string) => st(admin).post(`/account-requests/${id}`, { status: 'COMPLETED', reason: 'Approved deletion' });
      expect((await complete(rb).expect(422)).body.code).toBe('MEMBER_HAS_BALANCE');
      expect((await complete(ra).expect(422)).body.code).toBe('OWNER_MUST_TRANSFER');
      expect((await prisma.accountRequest.findUniqueOrThrow({ where: { id: rb } })).status).toBe('IN_REVIEW');
      expect((await prisma.user.findUniqueOrThrow({ where: { id: b.id } })).status).toBe('ACTIVE');

      const before = await balances(g.scopeId);
      expect((await complete(rc).expect(200)).body).toMatchObject({ status: 'COMPLETED', erased: true, signInAccountDeleted: true });
      expect(firebaseDeletedUids).toContain(c.token);

      const erased = await prisma.user.findUniqueOrThrow({ where: { id: c.id } });
      expect(erased).toMatchObject({ displayName: 'Former member', email: null, upiId: null, status: 'ANONYMIZED' });
      expect(await prisma.identity.count({ where: { userId: c.id } })).toBe(0);
      expect(await prisma.personalEntry.count({ where: { ownerId: c.id } })).toBe(0);
      expect(await prisma.session.count({ where: { userId: c.id, revokedAt: null } })).toBe(0);
      expect((await prisma.membership.findUniqueOrThrow({ where: { id: g.m[2] } })).status).toBe('LEFT');
      expect(await balances(g.scopeId)).toEqual(before); // shared history and balances untouched
      expect((await as(c).get('/me').expect(403)).body.code).toBe('NOT_REGISTERED');

      await complete(rc).expect(422); // already completed
      const log = await prisma.auditEntry.findFirst({ where: { action: 'ACCOUNT_ERASED', targetId: rc } });
      expect(log?.reason).toBe('Approved deletion');
    });
  });

  describe('A04 / A06 / A07 / A08 operations', () => {
    it('freezing a scope stops writes without touching history; unfreezing restores them', async () => {
      const [a, b] = await Promise.all([makeUser(prisma, 'Asha'), makeUser(prisma, 'Bharat')]);
      const g = await group(a, [b]);
      await expense(a, g.scopeId, g.m[0], g.m, '20000').expect(201);
      const before = await balances(g.scopeId);
      await stepUp(admin);
      await st(support).post(`/scopes/${g.scopeId}/freeze`, { reason: 'Mismatch alert' }).expect(403);
      await st(admin).post(`/scopes/${g.scopeId}/freeze`, { reason: 'Mismatch alert' }).expect(200);
      expect((await expense(a, g.scopeId, g.m[0], g.m, '1000').expect(422)).body.code).toBe('SCOPE_FROZEN');
      const flagged = (await st(admin).get('/groups?flagged=true').expect(200)).body.items as Json[];
      expect(flagged.find((x) => x.id === g.scopeId)).toMatchObject({ status: 'FROZEN', members: 2, balanceMismatch: false });
      await st(admin).post(`/scopes/${g.scopeId}/unfreeze`, { reason: 'Reconciled, no drift' }).expect(200);
      await expense(a, g.scopeId, g.m[0], g.m, '1000').expect(201);
      expect(before.length).toBeGreaterThan(0);
      await work();
      expect(await prisma.notification.count({ where: { kind: 'SCOPE_FROZEN', userId: { in: [a.id, b.id] } } })).toBe(2);
    });

    it('kill switches pause features; deferred features cannot be enabled', async () => {
      const [a, b] = await Promise.all([makeUser(prisma, 'Asha'), makeUser(prisma, 'Bharat')]);
      const g = await group(a, [b]);
      await expense(a, g.scopeId, g.m[0], g.m, '20000').expect(201);
      await stepUp(admin);

      const flags = (await st(admin).get('/flags').expect(200)).body as Json[];
      expect(flags.find((f) => f.code === 'wallet')).toMatchObject({ kind: 'DEFERRED', enabled: false, locked: true });
      expect((await st(admin).post('/flags/wallet', { enabled: true, reason: 'Trying it out' }).expect(422)).body.code).toBe('FLAG_DEFERRED');
      await st(admin).post('/flags/nope', { enabled: true, reason: 'Trying it out' }).expect(404);

      await st(admin).post('/flags/pause_exports', { enabled: true, reason: 'Storage incident' }).expect(200);
      await st(admin).post('/flags/pause_reminders', { enabled: true, reason: 'Spam report' }).expect(200);
      expect((await as(a).post('/exports', { from: '2026-12-01', to: '2026-12-20' }).expect(503)).body.code).toBe('FEATURE_PAUSED');
      expect((await as(a).post(`/scopes/${g.scopeId}/reminders`, { debtorMembershipId: g.m[1] }).expect(503)).body.code).toBe('FEATURE_PAUSED');
      await st(admin).post('/flags/pause_exports', { enabled: false, reason: 'Storage incident over' }).expect(200);
      await st(admin).post('/flags/pause_reminders', { enabled: false, reason: 'Spam handled' }).expect(200);
      await as(a).post(`/scopes/${g.scopeId}/reminders`, { debtorMembershipId: g.m[1] }).expect(200);
      expect(await prisma.auditEntry.count({ where: { action: 'FLAG_CHANGED', staffId: admin.id } })).toBe(4);
    });

    it('failed jobs can be retried once and are re-run idempotently', async () => {
      const job = await prisma.job.create({
        data: { kind: 'CLAIM_AGING', dedupeKey: `test-failed:${randomUUID()}`, payload: {}, status: 'FAILED', attempts: 6, lastError: 'boom' },
      });
      const list = (await st(admin).get('/jobs?status=FAILED').expect(200)).body;
      expect(list.items.find((j: Json) => j.id === job.id)).toMatchObject({ kind: 'CLAIM_AGING', lastError: 'boom' });
      expect(list.items[0].payload).toBeUndefined();
      await st(support).post(`/jobs/${job.id}/retry`, { reason: 'Transient DB error' }).expect(403);
      await st(admin).post(`/jobs/${job.id}/retry`, { reason: 'Transient DB error' }).expect(200);
      expect((await st(admin).post(`/jobs/${job.id}/retry`, { reason: 'Transient DB error' }).expect(422)).body.code).toBe('JOB_NOT_FAILED');
      await work();
      expect((await prisma.job.findUniqueOrThrow({ where: { id: job.id } })).status).toBe('DONE');
      await st(admin).get('/notifications/stats').expect(200);
      const dash = (await st(admin).get('/dashboard').expect(200)).body;
      expect(dash.groups.scopesWithBalanceMismatch).toBe(0);
      expect(dash.support.openDisputes).toBeGreaterThanOrEqual(0);
    });

    it('audit log: filterable, export is authorized, audited and formula-safe', async () => {
      const list = (await st(admin).get(`/audit?actor=staff&staffId=${admin.id}&limit=100`).expect(200)).body;
      expect(list.items.length).toBeGreaterThan(3);
      expect(list.items.every((e: Json) => e.actor.type === 'staff' && e.actor.id === admin.id)).toBe(true);
      await st(support).post('/audit/export', { reason: 'Quarterly review' }).expect(403);
      await stepUp(admin);
      const csv = await st(admin).post('/audit/export', { action: 'USER_SUSPENDED', reason: 'Quarterly review' }).expect(200);
      expect(csv.headers['content-type']).toContain('text/csv');
      const text = csv.text.replace(/^\uFEFF/, '');
      expect(text.split('\r\n')[0]).toBe('time_utc,actor_type,actor,action,target_type,target_id,reason,request_id');
      expect(text).toContain('USER_SUSPENDED');
      expect(await prisma.auditEntry.count({ where: { action: 'AUDIT_EXPORTED', staffId: admin.id } })).toBe(1);
    });
    it('staff management: one-time password, no self-change, an administrator always remains', async () => {
      await stepUp(admin);
      const created = (await st(admin).post('/staff', { email: 'new.agent@splivo.test', roles: ['SUPPORT'], reason: 'New hire' }).expect(201)).body;
      expect(created.temporaryPassword).toHaveLength(20);
      expect((await st(admin).post('/staff', { email: 'NEW.agent@splivo.test', roles: ['SUPPORT'], reason: 'New hire' }).expect(409)).body.code).toBe('STAFF_EXISTS');
      await st(admin).post('/staff', { email: 'x@splivo.test', roles: ['GOD_MODE'], reason: 'New hire' }).expect(422);
      expect((await st(admin).post(`/staff/${admin.id}/roles`, { roles: ['SUPPORT'], reason: 'Demote myself' }).expect(403)).body.code).toBe('SELF_CHANGE');

      await st(admin).post(`/staff/${support.id}/revoke-sessions`, { reason: 'Lost laptop' }).expect(200);
      expect((await st(support).get('/tickets').expect(401)).body.code).toBe('STAFF_SESSION_EXPIRED');

      const roster = (await st(admin).get('/staff').expect(200)).body as Json[];
      expect(roster.find((s) => s.id === created.id)).toMatchObject({ roles: ['SUPPORT'], mfaEnrolled: false, mustChangePassword: true });
      expect((await st(admin).get('/roles').expect(200)).body.map((r: Json) => r.code)).toEqual(['OPERATIONS', 'PLATFORM_ADMIN', 'SUPPORT']);
    });

  });
});
