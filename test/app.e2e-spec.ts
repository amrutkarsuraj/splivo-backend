import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { FirebaseService } from '../src/common/auth/firebase.service.js';
import { PrismaService } from '../src/common/prisma/prisma.service.js';
import { configureApp } from '../src/app.setup.js';

// No database or Firebase project needed: both are replaced with stubs.
describe('Splivo API (e2e)', () => {
  let app: INestApplication<App>;
  const prisma = {
    $queryRaw: vi.fn().mockResolvedValue([{ '?column?': 1 }]),
    user: { findUnique: vi.fn() },
    onModuleInit: vi.fn(),
    onModuleDestroy: vi.fn(),
  };
  const firebase = { projectId: 'splivo-test', verifyIdToken: vi.fn() };

  beforeAll(async () => {
    process.env.FIREBASE_PROJECT_ID = 'splivo-test';
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService).useValue(prisma)
      .overrideProvider(FirebaseService).useValue(firebase)
      .compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
  });

  afterAll(() => app.close());

  it('GET /health/live is public', () =>
    request(app.getHttpServer()).get('/health/live').expect(200, { status: 'ok' }));

  it('GET /v1/me without a token is 401', () =>
    request(app.getHttpServer()).get('/v1/me').expect(401));

  it('GET /v1/me with an invalid token is 401', async () => {
    firebase.verifyIdToken.mockRejectedValueOnce(new Error('bad'));
    await request(app.getHttpServer()).get('/v1/me').set('Authorization', 'Bearer x').expect(401);
  });

  it('GET /v1/me for a verified but unregistered UID is 403', async () => {
    firebase.verifyIdToken.mockResolvedValueOnce({ uid: 'u1', firebase: { sign_in_provider: 'google.com' } });
    prisma.user.findUnique.mockResolvedValueOnce(null);
    await request(app.getHttpServer()).get('/v1/me').set('Authorization', 'Bearer ok').expect(403);
  });

  it('suspended accounts are denied', async () => {
    firebase.verifyIdToken.mockResolvedValueOnce({ uid: 'u2', firebase: { sign_in_provider: 'google.com' } });
    prisma.user.findUnique.mockResolvedValueOnce({ id: 'x', status: 'SUSPENDED' });
    await request(app.getHttpServer()).get('/v1/me').set('Authorization', 'Bearer ok').expect(403);
  });
});
