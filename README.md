# splivo-backend

Splivo API and background worker: NestJS 12 (ESM), Prisma 6, PostgreSQL 16, Firebase Admin. Overview and status are in [../README.md](../README.md); rules for changing code are in [AGENTS.md](AGENTS.md).

## Run

```sh
cp .env.example .env          # every setting is documented there
npx prisma migrate deploy     # never `prisma db push`: 0002_constraints is hand-written SQL
npm run db:seed
npm run start:dev             # API on :3000, /health/live and /health/ready
npm run worker:dev            # outbox, notifications, push, recurring drafts, exports, cleanup
```

First staff account (prints a one-time password): `npm run build && npm run staff:create -- --email you@example.com --role PLATFORM_ADMIN`.

## Test

```sh
npm test            # unit (money math, staff crypto, CSV, …)
npm run test:e2e    # HTTP without a database
npm run test:db     # real PostgreSQL engine (PGlite) with migrations: business rules, step journeys, access sweep
npm run lint
```

## Layout

- `src/common/`: money math, ledger command service helpers, auth guard, storage (local / R2), flags, audit and outbox.
- `src/modules/`: feature modules (groups, expenses, settlements, personal, recurring, reports, support, admin, …).
- `src/worker/`: the worker process (`dist/worker.js`).
- `src/cli/staff-create.ts`: staff bootstrap.
- `prisma/`: schema, migrations, seed.

Production: [deploy/](deploy) and [docs/release/README.md](docs/release/README.md). Design documents and the project overview: [docs/](docs).
