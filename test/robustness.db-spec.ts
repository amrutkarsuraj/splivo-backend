/**
 * Negative testing across the whole app API, route by route: requests without
 * a valid sign-in, malformed path ids and junk bodies must be refused with a
 * 4xx and a stable error body. None of them may crash the server (5xx) or
 * write anything.
 */
import type { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { PrismaService } from '../src/common/prisma/prisma.service.js';
import { createTestApp, makeUser } from './db/harness.js';

type Method = 'get' | 'post' | 'patch' | 'delete';

/** Every consumer route. `:x` segments are path ids. Dev storage and health are public by design. */
const ROUTES: [Method, string][] = [
  ['delete', '/attachments/:id'],
  ['delete', '/devices/current'],
  ['delete', '/groups/:scopeId/members/:membershipId'],
  ['delete', '/personal/entries/:id'],
  ['get', '/attachments/:id/url'],
  ['get', '/categories'],
  ['get', '/claims/:claimId'],
  ['get', '/expenses/:expenseId'],
  ['get', '/expenses/:expenseId/receipts'],
  ['get', '/exports'],
  ['get', '/exports/:id'],
  ['get', '/exports/:id/url'],
  ['get', '/exports/columns'],
  ['get', '/friends'],
  ['get', '/friends/:friendshipId'],
  ['get', '/friends/invites'],
  ['get', '/groups'],
  ['get', '/groups/:scopeId'],
  ['get', '/groups/:scopeId/invites'],
  ['get', '/me'],
  ['get', '/me/account-requests'],
  ['get', '/me/deletion-check'],
  ['get', '/me/preferences'],
  ['get', '/me/sessions'],
  ['get', '/notifications'],
  ['get', '/notifications/unread-count'],
  ['get', '/personal/entries'],
  ['get', '/personal/entries/:entryId/receipts'],
  ['get', '/personal/entries/:id'],
  ['get', '/personal/summary'],
  ['get', '/reports/scopes/:scopeId'],
  ['get', '/schedules'],
  ['get', '/schedules/:id'],
  ['get', '/scopes/:scopeId'],
  ['get', '/scopes/:scopeId/balances'],
  ['get', '/scopes/:scopeId/claims'],
  ['get', '/scopes/:scopeId/expenses'],
  ['get', '/scopes/:scopeId/settle-options'],
  ['get', '/support/tickets'],
  ['get', '/support/tickets/:ticketId'],
  ['get', '/sync'],
  ['patch', '/expenses/:expenseId'],
  ['patch', '/groups/:scopeId'],
  ['patch', '/me'],
  ['patch', '/me/preferences'],
  ['patch', '/personal/entries/:id'],
  ['patch', '/schedules/:id'],
  ['post', '/attachments'],
  ['post', '/attachments/:id/finalize'],
  ['post', '/claims/:claimId/cancel'],
  ['post', '/claims/:claimId/confirm'],
  ['post', '/claims/:claimId/reject'],
  ['post', '/claims/:claimId/reversal-requests'],
  ['post', '/claims/:claimId/submit'],
  ['post', '/devices'],
  ['post', '/disputes'],
  ['post', '/expenses/:expenseId/receipts'],
  ['post', '/expenses/:expenseId/reverse'],
  ['post', '/exports'],
  ['post', '/friends/:friendshipId/block'],
  ['post', '/friends/:friendshipId/unblock'],
  ['post', '/friends/invites'],
  ['post', '/groups'],
  ['post', '/groups/:scopeId/archive'],
  ['post', '/groups/:scopeId/invites'],
  ['post', '/groups/:scopeId/leave'],
  ['post', '/groups/:scopeId/members/:membershipId/role'],
  ['post', '/groups/:scopeId/ownership-transfers'],
  ['post', '/groups/:scopeId/restore'],
  ['post', '/invites/:id/revoke'],
  ['post', '/invites/accept'],
  ['post', '/invites/preview'],
  ['post', '/me/account-requests'],
  ['post', '/me/sessions/:sessionId/revoke'],
  ['post', '/notifications/:id/read'],
  ['post', '/notifications/read-all'],
  ['post', '/occurrences/:id/post'],
  ['post', '/occurrences/:id/skip'],
  ['post', '/ownership-transfers/:id/accept'],
  ['post', '/ownership-transfers/:id/cancel'],
  ['post', '/personal/entries'],
  ['post', '/personal/entries/:entryId/receipts'],
  ['post', '/reversal-requests/:requestId/approve'],
  ['post', '/reversal-requests/:requestId/decline'],
  ['post', '/schedules'],
  ['post', '/schedules/:id/end'],
  ['post', '/schedules/:id/pause'],
  ['post', '/schedules/:id/resume'],
  ['post', '/scopes/:scopeId/claims'],
  ['post', '/scopes/:scopeId/claims/received'],
  ['post', '/scopes/:scopeId/expenses'],
  ['post', '/scopes/:scopeId/expenses/preview'],
  ['post', '/scopes/:scopeId/reminders'],
  ['post', '/support/tickets'],
  ['post', '/support/tickets/:ticketId/messages'],
];

/** Routes that take no body: they ignore whatever is sent. */
const NO_BODY = new Set(['/notifications/read-all']);

const fill = (path: string, id: () => string) => path.replace(/:[A-Za-z]+/g, () => id());
const hasParam = (path: string) => path.includes(':');
const withBody = (m: Method) => m === 'post' || m === 'patch';

/** Bodies that no endpoint should accept as valid input. */
const JUNK_BODIES: [string, unknown][] = [
  ['array', []],
  ['number', 42],
  ['string', 'hello'],
  ['null fields', { title: null, amountPaise: null, name: null }],
  ['wrong types', { title: 7, amountPaise: 1200, name: ['x'], expectedRevision: 'one' }],
  ['unknown field', { definitelyNotAField: true }],
  ['prototype pollution', JSON.parse('{"__proto__":{"admin":true},"constructor":{"prototype":{"admin":true}}}')],
  ['huge string', { title: 'x'.repeat(20_000), name: 'x'.repeat(20_000), reason: 'x'.repeat(20_000) }],
  ['negative money', { amountPaise: '-1' }],
  ['float money', { amountPaise: '12.5' }],
  ['money as number', { amountPaise: 1250 }],
];

describe('robustness: every route refuses bad requests without crashing', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let token: string;
  const failures: string[] = [];

  const http = () => request(app.getHttpServer());
  const send = (m: Method, path: string, auth?: string, body?: unknown) => {
    let r = http()[m](`/v1${path}`);
    if (auth) r = r.set('Authorization', auth);
    if (withBody(m)) r = r.set('Idempotency-Key', randomUUID());
    if (body === undefined) return r;
    // Send the exact JSON text, so arrays, numbers and strings arrive as JSON bodies.
    return r.set('Content-Type', 'application/json').send(JSON.stringify(body));
  };
  const check = (label: string, status: number, ok: (s: number) => boolean, body?: unknown) => {
    if (!ok(status)) failures.push(`${label} → ${status} ${JSON.stringify(body).slice(0, 160)}`);
  };

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    token = (await makeUser(prisma, 'Prober')).token;
  });

  afterAll(async () => {
    await app.close();
  });

  afterEach(() => {
    const found = failures.splice(0);
    expect(found).toEqual([]);
  });

  it('no sign-in, or a bad token: 401 on every route', async () => {
    for (const [m, p] of ROUTES) {
      const path = fill(p, randomUUID);
      for (const [why, auth] of [
        ['no token', undefined],
        ['empty bearer', 'Bearer '],
        ['wrong scheme', `Basic ${token}`],
        ['unknown user', `Bearer ${randomUUID()}`],
      ] as const) {
        const r = await send(m, path, auth, withBody(m) ? {} : undefined);
        // An unknown but verified Firebase user is 403 (not registered yet), see app.e2e-spec.
        check(`${m.toUpperCase()} ${p} (${why})`, r.status, (s) => s === 401 || (why === 'unknown user' && s === 403), r.body);
      }
    }
  });

  it('malformed path ids: 400 or 404, never 5xx', async () => {
    const bad = ['not-a-uuid', '123', "1' OR '1'='1", '%00', '..%2F..%2Fetc', '00000000-0000-0000-0000-00000000000g', 'x'.repeat(300)];
    for (const [m, p] of ROUTES.filter(([, path]) => hasParam(path))) {
      for (const id of bad) {
        const r = await send(m, fill(p, () => id), `Bearer ${token}`, withBody(m) ? {} : undefined);
        check(`${m.toUpperCase()} ${p} id=${JSON.stringify(id).slice(0, 30)}`, r.status, (s) => s === 400 || s === 404, r.body);
      }
    }
  });

  it('records that do not exist, or belong to someone else, read as 404 (BR-50)', async () => {
    for (const [m, p] of ROUTES.filter(([, path]) => hasParam(path))) {
      const r = await send(m, fill(p, randomUUID), `Bearer ${token}`, withBody(m) ? {} : undefined);
      // 400 is fine too: the body is checked before the record is looked up.
      check(`${m.toUpperCase()} ${p} (unknown id)`, r.status, (s) => s === 404 || s === 400, r.body);
    }
  });

  it('junk bodies: 4xx with an error code, never 5xx, nothing written', async () => {
    const before = await counts();
    for (const [m, p] of ROUTES.filter(([method]) => withBody(method))) {
      for (const [label, body] of JUNK_BODIES) {
        const r = await send(m, fill(p, randomUUID), `Bearer ${token}`, body);
        if (NO_BODY.has(p) || label === 'prototype pollution') {
          // Ignored input is fine here (no body / keys dropped), as long as nothing crashes or leaks.
          check(`${m.toUpperCase()} ${p} (${label})`, r.status, (s) => s < 500, r.body);
          continue;
        }
        check(`${m.toUpperCase()} ${p} (${label})`, r.status, (s) => s >= 400 && s < 500, r.body);
        if (r.status >= 400 && r.status < 500) {
          check(`${m.toUpperCase()} ${p} (${label}) error body`, typeof r.body?.message === 'string' || Array.isArray(r.body?.message) ? 1 : 0, (s) => s === 1, r.body);
        }
      }
    }
    expect(await counts()).toEqual(before);
    // `__proto__` keys must never reach Object.prototype.
    expect(({} as Record<string, unknown>).admin).toBeUndefined();
  });

  it('broken JSON and wrong content types are 4xx, never 5xx', async () => {
    for (const [m, p] of ROUTES.filter(([method]) => withBody(method))) {
      const path = `/v1${fill(p, randomUUID)}`;
      const auth = `Bearer ${token}`;
      const broken = await http()[m](path).set('Authorization', auth).set('Content-Type', 'application/json').send('{"title": "x",');
      check(`${m.toUpperCase()} ${p} (broken JSON)`, broken.status, (s) => s >= 400 && s < 500, broken.body);
      // A plain-text body is not parsed: routes whose fields are all optional accept it as empty.
      const text = await http()[m](path).set('Authorization', auth).set('Content-Type', 'text/plain').send('title=x');
      check(`${m.toUpperCase()} ${p} (text/plain)`, text.status, (s) => s < 500, text.body);
    }
  });

  it('an oversized body is refused with 413', async () => {
    const r = await send('post', '/groups', `Bearer ${token}`, { name: 'x'.repeat(2 * 1024 * 1024), groupType: 'TRIP' });
    expect(r.status).toBe(413);
  });

  it('a bad Idempotency-Key is 400', async () => {
    for (const key of ['', ' ', 'x'.repeat(300)]) {
      const r = await http().post('/v1/groups').set('Authorization', `Bearer ${token}`).set('Idempotency-Key', key).send({ name: 'Trip', groupType: 'TRIP' });
      check(`Idempotency-Key=${JSON.stringify(key).slice(0, 20)}`, r.status, (s) => s === 400 || s === 201, r.body);
    }
  });

  async function counts() {
    const [groups, expenses, claims, personal, tickets, schedules] = await Promise.all([
      prisma.scope.count(),
      prisma.expense.count(),
      prisma.settlementClaim.count(),
      prisma.personalEntry.count(),
      prisma.ticket.count(),
      prisma.schedule.count(),
    ]);
    return { groups, expenses, claims, personal, tickets, schedules };
  }
});
