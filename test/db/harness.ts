import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { inject } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import { configureApp } from '../../src/app.setup.js';
import { FirebaseService } from '../../src/common/auth/firebase.service.js';
import type { Actor } from '../../src/common/http/request-context.js';
import { PrismaService } from '../../src/common/prisma/prisma.service.js';

export const TEST_PROJECT = 'splivo-test';

/** Default sign-in time: an hour before the run, so "recent sign-in" checks need a fresh token. */
const SIGNED_IN_AT = Math.floor(Date.now() / 1000) - 3600;

/** A token for the same user as `token`, freshly signed in (reauthentication, M45). */
export const fresh = (token: string) => `${token}#fresh`;

/**
 * Fake Firebase: the bearer token *is* the UID, so tests can act as anyone.
 * Everything else (guards, pipes, Prisma, SQL triggers) is real.
 */
const firebaseStub = {
  projectId: TEST_PROJECT,
  verifyIdToken: async (bearer: string) => {
    const [token, flag] = bearer.split('#');
    return {
      uid: token,
      auth_time: flag === 'fresh' ? Math.floor(Date.now() / 1000) : SIGNED_IN_AT,
      // Tokens starting with "noname-" simulate a Google account without a name.
      name: token.startsWith('noname-') ? undefined : `User ${token.slice(0, 6)}`,
      email_verified: false,
      firebase: { sign_in_provider: 'google.com', identities: { 'google.com': [`sub-${token}`] } },
    };
  },
  deletedUids: [] as string[],
  async deleteUser(uid: string) {
    this.deletedUids.push(uid);
  },
};
export const firebaseDeletedUids = firebaseStub.deletedUids;

export async function createTestApp(): Promise<{ app: INestApplication; prisma: PrismaService }> {
  process.env.DATABASE_URL = inject('databaseUrl');
  process.env.FIREBASE_PROJECT_ID = TEST_PROJECT;
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(FirebaseService)
    .useValue(firebaseStub)
    .compile();
  const app = configureApp(moduleRef.createNestApplication());
  await app.init();
  return { app, prisma: app.get(PrismaService) };
}

export async function makeUser(prisma: PrismaService, name = 'Test user') {
  const uid = randomUUID();
  const user = await prisma.user.create({
    data: { firebaseProject: TEST_PROJECT, firebaseUid: uid, displayName: name, syncState: { create: {} } },
  });
  return { ...user, token: uid, actor: { userId: user.id, requestId: `test-${randomUUID()}` } satisfies Actor };
}
