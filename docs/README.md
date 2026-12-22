# Splivo

India-first expense sharing. Three repositories, one PostgreSQL ledger as the only write authority.

This overview lives in the backend repo with the design documents. The three repos:
[splivo-mobile-app](https://github.com/amrutkarsuraj/splivo-mobile-app),
[splivo-backend](https://github.com/amrutkarsuraj/splivo-backend) (also `docs/` and `deploy/`),
[splivo-admin-panel](https://github.com/amrutkarsuraj/splivo-admin-panel).
The folder names below are the local ones.

| Folder | What | Stack |
|---|---|---|
| `splivo_mobile/` | Android + iOS app | Flutter 3.41, Riverpod, GoRouter, Dio, Drift, Firebase Auth (Google, Apple on iOS) |
| `splivo-backend/` | API + background worker | NestJS 12, Prisma 6, PostgreSQL 16, Firebase Admin |
| `splivo-admin/` | Staff web console | Next.js 16, React 19, Tailwind 4 |
| `splivo-backend/docs/` | Design documents (source of truth) | TDD v1, DB design v1, Business Rules v2, Screens v2 |

## Local setup

1. **Database**: install Docker (or Postgres 16+), then `docker compose up -d` in `splivo-backend/`.
2. **Backend** (`splivo-backend/`):
   ```sh
   cp .env.example .env            # set FIREBASE_PROJECT_ID and credentials
   npx prisma migrate deploy       # 0001_init (50 tables) + 0002_constraints (checks, triggers, views)
   npm run db:seed                 # categories
   npm run start:dev               # http://localhost:3000, health at /health/live
   npm run worker:dev              # second process: outbox → notifications → push, retries, hourly cleanup and claim aging
   npm test && npm run test:e2e   # unit + HTTP tests, no database needed
   npm run test:db                 # real PostgreSQL (PGlite, in-process): migrations, SQL safeguards, groups/friends
   ```
3. **Mobile** (`splivo_mobile/`):
   ```sh
   dart pub global activate flutterfire_cli
   flutterfire configure           # creates the Firebase config files; enable Google sign-in in Firebase
   flutter run --dart-define-from-file=config/dev.json
   ```
   Android application ID: `com.splivo.app`. Push needs `flutterfire configure` (it adds the FCM config); without it the app runs and push stays off.

   **Step 5 settings** (`splivo-backend/.env`, documented in `.env.example`):
   - `STORAGE_DRIVER=local` keeps receipts in `.local-storage/` behind signed URLs for development. Production requires `r2` and the `R2_*` settings.
   - `PUSH_DRIVER=log` prints pushes instead of sending them. Use `fcm` with Firebase credentials to send for real.
   - `PUSH_TOKEN_KEY` (32 bytes, base64) encrypts device tokens at rest. It is required in production: `openssl rand -base64 32`.
   **Step 7 setting:** `STAFF_TOTP_KEY` (32 bytes, base64, different from `PUSH_TOKEN_KEY`) encrypts staff authenticator secrets. Create the first staff account with `npm run build && npm run staff:create -- --email you@example.com --role PLATFORM_ADMIN` (prints a one-time password).
4. **Admin** (`splivo-admin/`): `.env.local` holds `SPLIVO_API_URL=http://localhost:3000/v1`. Run `npx next dev -p 3001` → http://localhost:3001 and sign in with the staff account (password, then authenticator app). All API calls are made by the Next.js server; the staff token lives in an HttpOnly cookie. There is no development bypass.
5. **Production**: `splivo-backend/deploy/` (Docker Compose: PostgreSQL, migrations, API, worker, console, Caddy TLS) and the full release guide in [release/README.md](release/README.md). CI: `.github/workflows/ci.yml` in each repo.

## Status (build order from TDD §11)

- [x] **1. Foundation**: three projects, full schema (50 tables) as Prisma + SQL migrations, Firebase token auth, `POST /v1/auth/bootstrap`, `GET/PATCH /v1/me`, health checks, mobile sign-in → profile → five-tab shell, admin console shell (A01–A08).
- [x] **3a. Calculation engine** (`splivo-backend/src/common/money`): four split methods with largest remainder, ledger deltas, greedy simplification, direct-mode edge reduction with cycle removal, pending-claim reservations. 32 tests cover the BR examples and T01–T19.
- [x] **2. Friends, groups, invites, permissions**: API for groups (create, list, detail, settings, roles, remove/leave, ownership transfer, archive/restore), invite links (group and friend, hashed tokens, preview, idempotent accept, revoke), friends (list, detail with per-scope balances, block/unblock). Mobile screens M04, M07–M15 and Home totals. 30 database tests cover BR-03–BR-06, T22–T24 and the SQL safeguards.
- [x] **3b. Ledger and expenses**: ledger command service (scope lock, idempotency keys, revision check, zero-sum events with edges, balance and obligation projections rebuilt and verified in the same transaction, outbox, audit), expense API (preview, create, edit as reverse-and-repost with reason, reverse, list with cursor, detail with history), scope balances with suggested payments, categories. Mobile M16–M24: add/edit form with four split methods and multiple payers, review, expense detail with history/edit/reverse, expense list, balances explanation, direct friend ledger, quick-add scope picker. 14 more database tests (44 total) and 11 more mobile tests (18 total).
- [x] **4. Settlements**: payment claims (UPI / cash / bank) with reservations under the scope lock in both simplified and direct mode, receiver-only confirmation that posts the settlement exactly once, reject with reason, cancel, resubmit, automatic needs-review when an expense change makes a pending claim too large (claims never shrink silently), and undo of a confirmed settlement only with both parties' approval. Mobile M25–M29: settle-up form, UPI hand-off with copy fallback and "I have paid", claim detail with confirm/reject/undo, payments tab, pending claims on balances. 12 more database tests (56 total), 6 more mobile tests (24 total). Not yet: the 7-day pending reminder (BR-31) needs the background worker from step 5.
- [x] **5. Offline sync, receipts, push**: `GET /v1/sync` cursor feed (per-scope revisions, full reload for new scopes, tombstones for removed ones, reset on a bad cursor). Receipts: staged upload to a signed URL, server-side size and image-type check (wrong type is quarantined), up to 5 per expense, 5-minute signed read links, hourly cleanup. Notifications: outbox → inbox (deduplicated, no amounts on the lock screen), FCM sending with retries and backoff, dead tokens disabled, preferences with opt-outs and quiet hours, payment reminders (1 a day, 3 a week per person), and the 7-day pending-claim review (BR-31). Mobile: read cache when offline with an "as of" banner, queued new expenses sent later with the same idempotency key, receipt upload queue, sync status page (M47), inbox (M41), settings (M44), receipt viewer, remind button. 12 more database tests (68 total), 9 more mobile tests (33 total).
- [x] **6. Personal, recurring, flatmates, reports, CSV**: private income/spending records that only the owner can read (others get 404), with a duplicate warning, receipts and a monthly summary whose optional view adds only your share of group costs. Review-first recurring schedules (daily/weekly/monthly/yearly, Jan 31 → Feb 28 → Mar 31, Feb 29 → Feb 28): the worker creates one draft per due date, exactly once, even after downtime; nothing is posted or paid automatically. Pause, resume (from the next future date), skip, end; edits change future drafts only; a schedule pauses itself and tells its creator when someone on it leaves. Group reports (spend by category, month and person; repayments separate by confirmation date; reversed expenses excluded; outstanding all-time). CSV exports as private 24-hour jobs: access re-checked at request, build and download; formula-safe; no personal rows or UPI references in group files. Mobile M30–M40: personal tab, add/edit/detail, recurring list/form/detail with draft review, household dashboard and bill shortcuts for flats, reports with date presets and drill-down, export page. 10 more database tests (78 total), 7 more unit tests, 9 more mobile tests (42 total).
- [x] **7. Admin APIs, staff identity + MFA, support**: separate staff realm (password + mandatory TOTP, recovery codes, 12-hour sessions with 30-minute idle timeout, lockout, step-up for privileged actions, forced password change), roles SUPPORT / OPERATIONS / PLATFORM_ADMIN, append-only staff audit with CSV export. Console A01–A08: dashboard with balance-mismatch count, user lookup by exact email or ID, suspend, data and deletion requests, groups with freeze/unfreeze, support tickets and disputes (case view needs a written reason; staff can never edit balances or confirm a payment), jobs with retry, notification stats, kill switches, staff management. App M45–M46: help and tickets, report a problem on an expense or payment, disputes, signing out other devices, data copy and account deletion requests (fresh sign-in required). Completing a deletion erases the account (minimal identity in shared history; refused while any debt, claim, dispute or group ownership remains). 15 more database tests, 6 more mobile tests.
- [x] **8. Integration testing and release preparation**: full journey test and an access sweep over about 43 routes (`test/release.db-spec.ts`), production Docker Compose kit with TLS, backups and well-known files for invite links, CI workflow, Android release signing and App Links, release guide, privacy policy draft. **Beta and store submission need your accounts**: see [docs/release/README.md](release/README.md).

## Not yet verified

- Migrations run in tests on PGlite (PostgreSQL 17 in WebAssembly), not yet on a real PostgreSQL 16 server or under concurrent load.
- Invite links: Android App Links are set up (`https://<inviteHost>/i/`) but only verify once `deploy/well-known/assetlinks.json` holds your real signing-key fingerprints on your domain. iOS Universal Links need the Associated Domains capability and your Team ID.
- The Docker images and compose file were not built here (Docker is not installed on this machine).
- Receipts were tested against local storage only, not a real R2 bucket. Push was tested with the log driver only, not real FCM.
- Offline covers adding expenses. Editing, reversing and settling need a connection (the server is the only place that can check them safely).
- Quiet hours skip the push; the notification still lands in the inbox. Pushes are not held until quiet hours end.
- Google and Apple sign-in need your Firebase project (`flutterfire configure`, Apple provider enabled). The iOS app builds unsigned here (minimum iOS 15); it has not run on a device.
- Sign in with Apple is offered on iOS (guideline 4.8); Splivo's Apple access is revoked when someone requests deletion.
- Open decisions in the docs still stand: limits, retention periods. Staff identity is self-hosted (password + TOTP) and can be swapped for an identity provider later.
