/**
 * Step 2: friends, groups, invites and permissions over HTTP, against a real
 * PostgreSQL engine. Covers BR-03 – BR-06 and QA T22 – T24.
 */
import type { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { PrismaService } from '../src/common/prisma/prisma.service.js';
import { createTestApp, makeUser } from './db/harness.js';

type User = Awaited<ReturnType<typeof makeUser>>;

describe('friends, groups and invites (HTTP + DB)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let owner: User, asha: User, bharat: User, stranger: User;

  const as = (u: User) => {
    const auth = (r: request.Test) => r.set('Authorization', `Bearer ${u.token}`);
    const http = request(app.getHttpServer());
    return {
      get: (p: string) => auth(http.get(`/v1${p}`)),
      post: (p: string, body: object = {}, headers: Record<string, string> = {}) =>
        auth(http.post(`/v1${p}`)).set(headers).send(body),
      patch: (p: string, body: object) => auth(http.patch(`/v1${p}`)).send(body),
      del: (p: string, body: object = {}) => auth(http.delete(`/v1${p}`)).send(body),
    };
  };

  const createGroup = async (u: User, name = 'Flat 302') => {
    const res = await as(u).post('/groups', { name, groupType: 'FLAT' }, { 'Idempotency-Key': randomUUID() }).expect(201);
    return res.body as { scopeId: string; revision: number; myMembershipId: string };
  };
  const inviteAndJoin = async (scopeId: string, by: User, ...joiners: User[]) => {
    const inv = await as(by).post(`/groups/${scopeId}/invites`).expect(201);
    for (const j of joiners) await as(j).post('/invites/accept', { token: inv.body.url }).expect(200);
    return inv.body as { id: string; token: string; url: string };
  };
  const membershipOf = async (scopeId: string, u: User) =>
    prisma.membership.findUniqueOrThrow({ where: { scopeId_userId: { scopeId, userId: u.id } } });

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    owner = await makeUser(prisma, 'Suraj');
    asha = await makeUser(prisma, 'Asha');
    bharat = await makeUser(prisma, 'Bharat');
    stranger = await makeUser(prisma, 'Stranger');
  });

  afterAll(() => app.close());

  describe('auth bootstrap', () => {
    it('creates one account per Firebase UID and is idempotent (BR-01)', async () => {
      const uid = `noname-${randomUUID()}`;
      const http = request(app.getHttpServer());
      await http.post('/v1/auth/bootstrap').set('Authorization', `Bearer ${uid}`).send({}).expect(400);
      const first = await http.post('/v1/auth/bootstrap').set('Authorization', `Bearer ${uid}`).send({ displayName: '  Neha ' }).expect(200);
      const again = await http.post('/v1/auth/bootstrap').set('Authorization', `Bearer ${uid}`).send({}).expect(200);
      expect(first.body.displayName).toBe('Neha');
      expect(again.body.id).toBe(first.body.id);
      expect(await prisma.user.count({ where: { firebaseUid: uid } })).toBe(1);
    });
  });

  describe('groups', () => {
    it('creates a group with the creator as owner (BR-04, M11)', async () => {
      const g = await createGroup(owner);
      const detail = await as(owner).get(`/groups/${g.scopeId}`).expect(200);
      expect(detail.body).toMatchObject({ name: 'Flat 302', groupType: 'FLAT', myRole: 'OWNER', status: 'ACTIVE', totalSpendPaise: '0' });
      expect(detail.body.members).toHaveLength(1);
      expect(g.revision).toBe(1);
    });

    it('replays a duplicate submit and rejects a changed payload under the same key (BR-14, T31)', async () => {
      const key = randomUUID();
      const a = await as(owner).post('/groups', { name: 'Goa trip', groupType: 'TRIP' }, { 'Idempotency-Key': key }).expect(201);
      const b = await as(owner).post('/groups', { name: 'Goa trip', groupType: 'TRIP' }, { 'Idempotency-Key': key }).expect(201);
      expect(b.body.scopeId).toBe(a.body.scopeId);
      await as(owner).post('/groups', { name: 'Goa trip 2', groupType: 'TRIP' }, { 'Idempotency-Key': key }).expect(409);
      await as(owner).post('/groups', { name: 'No key', groupType: 'TRIP' }).expect(400);
    });

    it('validates input', async () => {
      await as(owner).post('/groups', { name: '', groupType: 'FLAT' }, { 'Idempotency-Key': randomUUID() }).expect(400);
      await as(owner).post('/groups', { name: 'X', groupType: 'PARTY' }, { 'Idempotency-Key': randomUUID() }).expect(400);
      await as(owner).post('/groups', { name: 'X', groupType: 'FLAT', extra: 1 }, { 'Idempotency-Key': randomUUID() }).expect(400);
    });

    it('hides groups from non-members as 404 (BR-50)', async () => {
      const g = await createGroup(owner);
      await as(stranger).get(`/groups/${g.scopeId}`).expect(404);
      await as(stranger).get(`/groups/${randomUUID()}`).expect(404);
    });

    it('lists only my groups', async () => {
      const g = await createGroup(owner, 'Listed group');
      const mine = await as(owner).get('/groups').expect(200);
      expect(mine.body.map((x: { scopeId: string }) => x.scopeId)).toContain(g.scopeId);
      const theirs = await as(stranger).get('/groups').expect(200);
      expect(theirs.body.map((x: { scopeId: string }) => x.scopeId)).not.toContain(g.scopeId);
    });

    it('only the owner changes settings; stale revision is 409', async () => {
      const g = await createGroup(owner);
      await inviteAndJoin(g.scopeId, owner, asha);
      const current = (await as(owner).get(`/groups/${g.scopeId}`)).body.revision;
      await as(asha).patch(`/groups/${g.scopeId}`, { name: 'Hijack', expectedRevision: current }).expect(403);
      const ok = await as(owner).patch(`/groups/${g.scopeId}`, { name: 'Flat 302B', simplifyDebts: false, expectedRevision: current }).expect(200);
      expect(ok.body).toMatchObject({ name: 'Flat 302B', simplifyDebts: false });
      const stale = await as(owner).patch(`/groups/${g.scopeId}`, { name: 'Again', expectedRevision: current }).expect(409);
      expect(stale.body.currentRevision).toBe(ok.body.revision);
      const audits = await prisma.auditEntry.count({ where: { action: 'GROUP_SETTINGS_UPDATE', targetId: g.scopeId } });
      expect(audits).toBe(1);
    });

    it('blocks the simplify toggle while a claim is open', async () => {
      const g = await createGroup(owner);
      await inviteAndJoin(g.scopeId, owner, asha);
      const [o, a] = [await membershipOf(g.scopeId, owner), await membershipOf(g.scopeId, asha)];
      await prisma.settlementClaim.create({ data: { scopeId: g.scopeId, debtorId: a.id, creditorId: o.id, amountPaise: 100n, method: 'UPI', status: 'PENDING' } });
      const rev = (await as(owner).get(`/groups/${g.scopeId}`)).body.revision;
      await as(owner).patch(`/groups/${g.scopeId}`, { simplifyDebts: false, expectedRevision: rev }).expect(422);
    });
  });

  describe('invites', () => {
    it('accepting the same link twice gives one membership (T22)', async () => {
      const g = await createGroup(owner);
      const inv = await as(owner).post(`/groups/${g.scopeId}/invites`).expect(201);
      expect(inv.body.url).toMatch(/\/i\/[A-Za-z0-9_-]{43}$/);
      const first = await as(asha).post('/invites/accept', { token: inv.body.token }).expect(200);
      const second = await as(asha).post('/invites/accept', { token: inv.body.url }).expect(200);
      expect(second.body).toMatchObject({ membershipId: first.body.membershipId, alreadyMember: true });
      expect(await prisma.membership.count({ where: { scopeId: g.scopeId, userId: asha.id } })).toBe(1);
      // A group link is reusable by others.
      await as(bharat).post('/invites/accept', { token: inv.body.token }).expect(200);
    });

    it('stores only the token hash', async () => {
      const g = await createGroup(owner);
      const inv = await as(owner).post(`/groups/${g.scopeId}/invites`).expect(201);
      const row = await prisma.invite.findUniqueOrThrow({ where: { id: inv.body.id } });
      expect(row.tokenHash).not.toContain(inv.body.token);
      expect(row.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    });

    it('previews without financial data, then rejects revoked and expired links', async () => {
      const g = await createGroup(owner);
      const inv = await as(owner).post(`/groups/${g.scopeId}/invites`).expect(201);
      const p = await as(asha).post('/invites/preview', { token: inv.body.token }).expect(200);
      expect(p.body).toMatchObject({ kind: 'GROUP', groupName: 'Flat 302', memberCount: 1, alreadyMember: false, invitedBy: 'Suraj' });
      expect(JSON.stringify(p.body)).not.toMatch(/Paise/);

      await as(owner).post(`/invites/${inv.body.id}/revoke`).expect(200);
      expect((await as(asha).post('/invites/accept', { token: inv.body.token }).expect(410)).body.code).toBe('INVITE_REVOKED');

      const inv2 = await as(owner).post(`/groups/${g.scopeId}/invites`).expect(201);
      await prisma.invite.update({ where: { id: inv2.body.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
      expect((await as(asha).post('/invites/accept', { token: inv2.body.token }).expect(410)).body.code).toBe('INVITE_EXPIRED');
      await as(asha).post('/invites/accept', { token: 'x'.repeat(43) }).expect(404);
    });

    it('members cannot invite; delegated admins can; admins cannot change roles (BR-05)', async () => {
      const g = await createGroup(owner);
      await inviteAndJoin(g.scopeId, owner, asha, bharat);
      await as(asha).post(`/groups/${g.scopeId}/invites`).expect(403);
      const a = await membershipOf(g.scopeId, asha);
      const b = await membershipOf(g.scopeId, bharat);
      await as(owner).post(`/groups/${g.scopeId}/members/${a.id}/role`, { role: 'ADMIN' }).expect(200);
      await as(asha).post(`/groups/${g.scopeId}/invites`).expect(201);
      await as(asha).post(`/groups/${g.scopeId}/members/${b.id}/role`, { role: 'ADMIN' }).expect(403);
      const o = await membershipOf(g.scopeId, owner);
      await as(owner).post(`/groups/${g.scopeId}/members/${o.id}/role`, { role: 'MEMBER' }).expect(422);
    });
  });

  describe('membership lifecycle', () => {
    it('blocks leave and removal while a member has a balance (T23)', async () => {
      const g = await createGroup(owner);
      await inviteAndJoin(g.scopeId, owner, asha);
      const a = await membershipOf(g.scopeId, asha);
      await prisma.scopeBalance.create({ data: { scopeId: g.scopeId, memberId: a.id, netPaise: -10000n, revision: 1 } });
      expect((await as(asha).post(`/groups/${g.scopeId}/leave`).expect(422)).body.code).toBe('MEMBER_HAS_BALANCE');
      await as(owner).del(`/groups/${g.scopeId}/members/${a.id}`).expect(422);
      await prisma.scopeBalance.update({ where: { scopeId_memberId: { scopeId: g.scopeId, memberId: a.id } }, data: { netPaise: 0n } });
      await as(asha).post(`/groups/${g.scopeId}/leave`).expect(200);
      expect((await membershipOf(g.scopeId, asha)).status).toBe('LEFT');
      await as(asha).get(`/groups/${g.scopeId}`).expect(404);
    });

    it('owner must transfer before leaving; transfer needs acceptance', async () => {
      const g = await createGroup(owner);
      await inviteAndJoin(g.scopeId, owner, asha, bharat);
      expect((await as(owner).post(`/groups/${g.scopeId}/leave`).expect(422)).body.code).toBe('OWNER_MUST_TRANSFER');

      const a = await membershipOf(g.scopeId, asha);
      const req = await as(owner).post(`/groups/${g.scopeId}/ownership-transfers`, { toMembershipId: a.id }).expect(201);
      const b = await membershipOf(g.scopeId, bharat);
      await as(owner).post(`/groups/${g.scopeId}/ownership-transfers`, { toMembershipId: b.id }).expect(409);
      const transferId = req.body.pendingTransfer.id;
      await as(bharat).post(`/ownership-transfers/${transferId}/accept`).expect(404);
      await as(asha).post(`/ownership-transfers/${transferId}/accept`).expect(200);

      expect((await membershipOf(g.scopeId, asha)).role).toBe('OWNER');
      expect((await membershipOf(g.scopeId, owner)).role).toBe('ADMIN');
      await as(owner).post(`/groups/${g.scopeId}/leave`).expect(200);
    });

    it('a removed member can rejoin with a valid link', async () => {
      const g = await createGroup(owner);
      const inv = await inviteAndJoin(g.scopeId, owner, bharat);
      const b = await membershipOf(g.scopeId, bharat);
      await as(owner).del(`/groups/${g.scopeId}/members/${b.id}`, { reason: 'moved out' }).expect(200);
      expect((await membershipOf(g.scopeId, bharat)).status).toBe('REMOVED');
      const again = await as(bharat).post('/invites/accept', { token: inv.token }).expect(200);
      expect(again.body.membershipId).toBe(b.id); // history keeps the same membership row
    });
  });

  describe('archive', () => {
    it('rejects archive with any unresolved balance (T24), then archives read-only', async () => {
      const g = await createGroup(owner);
      await inviteAndJoin(g.scopeId, owner, asha);
      const a = await membershipOf(g.scopeId, asha);
      await prisma.scopeBalance.create({ data: { scopeId: g.scopeId, memberId: a.id, netPaise: 500n, revision: 1 } });
      expect((await as(owner).post(`/groups/${g.scopeId}/archive`).expect(422)).body.code).toBe('SCOPE_HAS_BALANCES');
      await prisma.scopeBalance.update({ where: { scopeId_memberId: { scopeId: g.scopeId, memberId: a.id } }, data: { netPaise: 0n } });
      await as(asha).post(`/groups/${g.scopeId}/archive`).expect(403);
      await as(owner).post(`/groups/${g.scopeId}/archive`).expect(200);

      await as(owner).post(`/groups/${g.scopeId}/invites`).expect(422);
      const archived = await as(owner).get('/groups?status=archived').expect(200);
      expect(archived.body.map((x: { scopeId: string }) => x.scopeId)).toContain(g.scopeId);
      await as(owner).post(`/groups/${g.scopeId}/restore`).expect(200);
    });
  });

  describe('friends', () => {
    it('friend invite creates a friendship with a direct scope (BR-03)', async () => {
      const inv = await as(asha).post('/friends/invites').expect(201);
      expect((await as(asha).post('/invites/accept', { token: inv.body.token }).expect(422)).body.code).toBe('SELF_INVITE');
      const res = await as(bharat).post('/invites/accept', { token: inv.body.token }).expect(200);
      expect(res.body).toMatchObject({ kind: 'FRIEND', alreadyFriends: false });
      // Single use: a third person cannot reuse it; the acceptor can replay it.
      expect((await as(stranger).post('/invites/accept', { token: inv.body.token }).expect(410)).body.code).toBe('INVITE_USED');
      await as(bharat).post('/invites/accept', { token: inv.body.token }).expect(200);

      const scope = await prisma.scope.findUniqueOrThrow({ where: { id: res.body.scopeId }, include: { memberships: true } });
      expect(scope.kind).toBe('DIRECT');
      expect(scope.memberships).toHaveLength(2);

      // Accepting the reverse invite is idempotent: one friendship, one scope.
      const back = await as(bharat).post('/friends/invites').expect(201);
      const again = await as(asha).post('/invites/accept', { token: back.body.token }).expect(200);
      expect(again.body).toMatchObject({ friendshipId: res.body.friendshipId, scopeId: res.body.scopeId, alreadyFriends: true });

      const list = await as(asha).get('/friends').expect(200);
      expect(list.body).toEqual([expect.objectContaining({ displayName: 'Bharat', status: 'ACTIVE', directNetPaise: '0' })]);
    });

    it('detail shows direct and shared-group balances separately; others get 404', async () => {
      const ua = await makeUser(prisma, 'Ravi');
      const ub = await makeUser(prisma, 'Meera');
      const inv = await as(ua).post('/friends/invites').expect(201);
      const f = (await as(ub).post('/invites/accept', { token: inv.body.token }).expect(200)).body;
      const g = await createGroup(ua, 'Trip');
      await inviteAndJoin(g.scopeId, ua, ub);

      const d = await as(ua).get(`/friends/${f.friendshipId}`).expect(200);
      expect(d.body.friend.displayName).toBe('Meera');
      expect(d.body.direct.scopeId).toBe(f.scopeId);
      expect(d.body.sharedGroups).toEqual([expect.objectContaining({ scopeId: g.scopeId, name: 'Trip', myNetPaise: '0' })]);
      await as(stranger).get(`/friends/${f.friendshipId}`).expect(404);
    });

    it('blocking keeps the record, hides the UPI ID and blocks re-invites', async () => {
      const ua = await makeUser(prisma, 'Kiran');
      const ub = await makeUser(prisma, 'Dev');
      await prisma.user.update({ where: { id: ub.id }, data: { upiId: 'dev@okbank' } });
      const inv = await as(ua).post('/friends/invites').expect(201);
      const f = (await as(ub).post('/invites/accept', { token: inv.body.token }).expect(200)).body;
      expect((await as(ua).get(`/friends/${f.friendshipId}`)).body.friend.upiId).toBe('dev@okbank');

      await as(ub).post(`/friends/${f.friendshipId}/block`).expect(200);
      const seen = await as(ua).get(`/friends/${f.friendshipId}`).expect(200);
      expect(seen.body).toMatchObject({ status: 'BLOCKED', blockedByMe: false });
      expect(seen.body.friend.upiId).toBeNull();
      await as(ua).post(`/friends/${f.friendshipId}/unblock`).expect(403);

      const inv2 = await as(ua).post('/friends/invites').expect(201);
      expect((await as(ub).post('/invites/accept', { token: inv2.body.token }).expect(422)).body.code).toBe('FRIENDSHIP_BLOCKED');
      await as(ub).post(`/friends/${f.friendshipId}/unblock`).expect(200);
    });
  });

  describe('sync feeds', () => {
    it('every command advances the scope revision and records changes', async () => {
      const g = await createGroup(owner);
      await inviteAndJoin(g.scopeId, owner, asha);
      const changes = await prisma.scopeChange.findMany({ where: { scopeId: g.scopeId }, orderBy: { revision: 'asc' } });
      expect(changes.map((c) => (c.payload as { type: string }).type)).toEqual(['GROUP_CREATED', 'MEMBER_JOINED']);
      const ashaFeed = await prisma.userChange.findMany({ where: { userId: asha.id } });
      expect(ashaFeed.some((c) => (c.payload as { scopeId?: string }).scopeId === g.scopeId)).toBe(true);
      expect(await prisma.outbox.count({ where: { scopeId: g.scopeId, eventType: 'MEMBER_JOINED' } })).toBe(1);
    });
  });
});
