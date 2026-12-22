#!/usr/bin/env node
/**
 * Local PostgreSQL without Docker: PGlite (PostgreSQL in WebAssembly) behind a
 * socket server, with data kept in .pglite-dev/ between runs. Development only.
 *
 *   npm run db:dev                       # leave running in its own terminal
 *   export DATABASE_URL='postgresql://postgres:postgres@127.0.0.1:54320/postgres?pgbouncer=true&sslmode=disable'
 *   npx prisma migrate deploy && npm run db:seed
 *
 * Several clients may connect (API, worker, Prisma CLI); PGlite has one session,
 * so the server runs one query at a time and keeps each transaction to its own
 * connection. Fine for trying the app, not for load.
 */
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';

const port = Number(process.env.DEV_DB_PORT ?? 54320);
const dataDir = process.env.DEV_DB_DIR ?? '.pglite-dev';

const db = await PGlite.create({ dataDir });
const server = new PGLiteSocketServer({ db, port, host: '127.0.0.1', maxConnections: 30 });
await server.start();
console.log(`dev database ready (data in ${dataDir}/)`);
console.log(`DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:${port}/postgres?pgbouncer=true&sslmode=disable`);

const stop = async () => {
  await server.stop();
  await db.close();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
