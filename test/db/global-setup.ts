import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import type { TestProject } from 'vitest/node';

const run = promisify(exec);

declare module 'vitest' {
  export interface ProvidedContext {
    databaseUrl: string;
  }
}

/**
 * Starts an in-memory PostgreSQL (PGlite) in this process, applies the real
 * migrations and seed, and hands the URL to the tests. No Docker needed.
 * PGlite has a single session, so Prisma is limited to one connection and must
 * not cache prepared statements across clients (pgbouncer=true).
 */
export default async function setup(project: TestProject) {
  const db = await PGlite.create();
  const port = 54100 + Math.floor(Math.random() * 800);
  const server = new PGLiteSocketServer({ db, port, host: '127.0.0.1', maxConnections: 10 });
  await server.start();
  const url = `postgresql://postgres:postgres@127.0.0.1:${port}/postgres?connection_limit=1&pgbouncer=true&sslmode=disable`;
  const env = { ...process.env, DATABASE_URL: url };
  // Must be async: the database server lives on this process's event loop.
  await run('npx prisma migrate deploy', { env });
  await run('npx prisma db execute --file prisma/seed.sql --schema prisma/schema.prisma', { env });
  project.provide('databaseUrl', url);

  return async () => {
    await server.stop();
    await db.close();
  };
}
