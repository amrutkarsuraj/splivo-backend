import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service.js';

const MAX_CHANGES_PER_SCOPE = 200;
const MAX_USER_CHANGES = 500;

interface Cursor {
  v: 1;
  /** user_changes revision seen. */
  u: number;
  /** scope id → scope revision seen. */
  s: Record<string, number>;
}

/**
 * TDD §7 offline contract: pull by monotonic cursor, including tombstones.
 * The feed says *what* changed (scope revisions and change types); clients
 * then re-fetch the affected screens through the normal, authorised
 * endpoints. Nothing financial is ever derived from the feed itself.
 */
@Injectable()
export class SyncService {
  constructor(private readonly prisma: PrismaService) {}

  async pull(userId: string, rawCursor?: string) {
    const prev = decode(rawCursor);
    const reset = rawCursor !== undefined && prev === null;
    const seen = prev ?? { v: 1 as const, u: 0, s: {} };

    const memberships = await this.prisma.membership.findMany({
      where: { userId, status: 'ACTIVE' },
      include: { scope: { select: { id: true, kind: true, revision: true, status: true } } },
    });
    const userState = await this.prisma.userSyncState.findUnique({ where: { userId } });
    const userRevision = userState?.revision ?? 0;

    const scopes = [];
    for (const m of memberships) {
      const from = seen.s[m.scopeId] ?? 0;
      if (prev && m.scope.revision <= from) continue;
      // First sight of a scope (or a reset) means "load it fresh", not a change list.
      const fresh = !prev || !(m.scopeId in seen.s);
      const changes = fresh
        ? []
        : await this.prisma.scopeChange.findMany({
            where: { scopeId: m.scopeId, revision: { gt: from } },
            orderBy: { revision: 'asc' },
            take: MAX_CHANGES_PER_SCOPE + 1,
          });
      scopes.push({
        scopeId: m.scopeId,
        kind: m.scope.kind,
        status: m.scope.status,
        revision: m.scope.revision,
        full: fresh || changes.length > MAX_CHANGES_PER_SCOPE,
        changes: changes.slice(0, MAX_CHANGES_PER_SCOPE).map((c) => ({ revision: c.revision, ...(c.payload as object) })),
      });
    }

    const active = new Set(memberships.map((m) => m.scopeId));
    const removedScopeIds = Object.keys(seen.s).filter((id) => !active.has(id));

    const userChanges =
      userRevision > seen.u
        ? await this.prisma.userChange.findMany({
            where: { userId, revision: { gt: seen.u } },
            orderBy: { revision: 'asc' },
            take: MAX_USER_CHANGES,
          })
        : [];

    const next: Cursor = {
      v: 1,
      u: userChanges.at(-1)?.revision ?? seen.u,
      s: Object.fromEntries(memberships.map((m) => [m.scopeId, m.scope.revision])),
    };
    return {
      cursor: encode(next),
      reset,
      serverTime: new Date(),
      scopes,
      removedScopeIds,
      user: {
        revision: next.u,
        hasMore: next.u < userRevision,
        changes: userChanges.map((c) => ({ revision: c.revision, ...(c.payload as object) })),
      },
    };
  }
}

function encode(c: Cursor): string {
  return Buffer.from(JSON.stringify(c)).toString('base64url');
}

/** An unreadable cursor is not an error: the client gets a full snapshot (reset). */
function decode(raw?: string): Cursor | null {
  if (!raw) return null;
  try {
    const c = JSON.parse(Buffer.from(raw, 'base64url').toString()) as Cursor;
    const ok =
      c.v === 1 && Number.isInteger(c.u) && c.u >= 0 && typeof c.s === 'object' && c.s !== null &&
      Object.entries(c.s).every(([k, v]) => /^[0-9a-f-]{36}$/.test(k) && Number.isInteger(v) && v >= 0);
    return ok ? c : null;
  } catch {
    return null;
  }
}
