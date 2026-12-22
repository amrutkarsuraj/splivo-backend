INDIA-FIRST EXPENSE SHARING   /   TECHNICAL DESIGN 

# **Technical Design Document** 

India-first expense sharing application 

Version 1.0, 22 December 2026, prepared for Suraj Amrutkar 

### **Engineering decision** 

Build a modular NestJS backend and Flutter mobile client, with PostgreSQL as the authoritative ledger. Start with a single modest VPS and managed external authentication, receipt storage and push delivery. This design prioritizes correct balances, a low recurring cost and a migration path to independent workers and databases when demand grows. 

### **Scope and release boundary** 

Confirmed: Google Sign-In for initial authentication; no OTP, advanced AI, business management, or subscriptions. MVP includes friends, groups, flatmates, multiple payers, four split methods, manual and partial settlement claims, personal tracking, review-first recurring drafts, receipts, CSV exports, notifications and web admin. UPI is an optional external-app handoff; no custody, automated bank verification or in-app transfer. 

The existing v2 screen and business-rule documents take precedence over the original PRD where scope differs. Other limits and defaults in this TDD are proposed engineering decisions, not evidence of a built or tested system. 

### **Reading guide** 

|**Section (page)**|**Engineering area**|
|---|---|
|2–3|Architecture, stack, responsibility and modules|
|4–5|Identity, authorization, ledger and database|
|6–7|Settlement, recurrence, API and offline sync|
|8–9|Storage, notifications, admin and security|
|10–11|Deployment, operations, quality and rollout|
|12|Decision log, references and next deliverables|



### **Companion artifact** 

The separate System Architecture Diagrams PDF shows runtime topology, financial transaction and settlement workflow, and offline/storage/notification paths. 

TDD v1.0 — engineering review draft    1 

INDIA-FIRST EXPENSE SHARING   /   TECHNICAL DESIGN 

## **2. System architecture and component decisions** 

|**Layer**|**Technology and responsibility**|
|---|---|
|Mobile|Flutter/Dart, Riverpod, GoRouter, Dio, Freezed, Drift/SQLite; Android and iOS.|
|API|NestJS/TypeScript modular monolith; Prisma; REST JSON, versioned<br>OpenAPI.|
|Persistence|PostgreSQL; durable ledger, identity mapping, jobs, outbox, metadata and audit.|
|Identity|Firebase Auth with Google provider; Firebase Admin verifies ID tokens.|
|Receipts|Private Cloudflare R2; S3-compatible signed operations; metadata in<br>PostgreSQL.|
|Messaging|FCM with APNs on iOS; flutter_local_notifications for device display.|
|Admin|Next.js/React web; restricted staff identity and MFA; same API, separate<br>namespace.|
|Infrastructure|Docker Compose, reverse proxy TLS, VPS, GitHub Actions, backups off-host.|



### **Runtime boundaries** 

Flutter never connects directly to PostgreSQL or receives R2 service credentials. It authenticates with Firebase, then sends a Firebase ID token to the API. The API resolves an internal user ID and checks scope permissions on every operation. R2 traffic may go directly from client to object storage using a short-lived authorized URL. Notifications are asynchronous effects, not transaction prerequisites. 

Deploy API and worker from the same codebase as separate processes. Use PostgreSQL-backed durable jobs and transactional outbox initially; no Redis or microservices required for launch. Separate admin and consumer authorization, even if both use the same backend. All environment secrets reside on the server or CI secret store. 

### **Principle** 

One write authority; no money state derived solely from app cache, device clocks, push notifications or UPI response strings. 

TDD v1.0 — engineering review draft    2 

INDIA-FIRST EXPENSE SHARING   /   TECHNICAL DESIGN 

## **3. Module map and code organization** 

|**Domain module**|**Screens / responsibility**|
|---|---|
|Auth, profile, access|M01–04, M43–45: identity, profile, invites, sessions, deletion requests.|
|Friends and groups|M05–15: relationships, scope lifecycle, membership, roles, balance views.|
|Expenses and ledger|M16–24: payers, shares, validation, preview, post, correction, explainable<br>balances.|
|Settlements|M25–29: claims, receiver confirmation, reservations, UPI fallback,<br>reversals.|
|Personal and recurring|M30–35: private entries, templates, due drafts, pause and skip.|
|Flatmates and reports|M36–40: existing group ledger, household categories, filters, CSV jobs.|
|Activity and support|M41–42, M46–47: reminders, disputes, sync state, retry and event history.|
|Administration|A01–08: staff operations, users, groups, tickets, jobs, flags, audit.|



### **Flutter structure** 

lib/app/ (router, environment, theme); lib/core/ (network, auth, error, database, sync, money, widgets); lib/features/{feature}/ (data, domain, presentation). Repositories expose domain models and Drift streams; Riverpod providers inject repositories and use cases. UI must not calculate confirmed ledger state from arbitrary local records. 

### **NestJS structure** 

src/modules/ (auth, users, groups, friends, expenses, ledger, settlements, recurring, personal, reports, attachments, notifications, sync, admin, support); src/common/ (guards, DTOs, filters, interceptors, money); prisma/ (schema, migrations); worker/ (job handlers). Feature modules call ledger command service, never write ledger tables directly. 

Keep a shared fixture suite for split and rounding cases. Do not share production secrets or platform-specific Firebase configuration between environments. 

TDD v1.0 — engineering review draft    3 

INDIA-FIRST EXPENSE SHARING   /   TECHNICAL DESIGN 

## **4. Identity, authorization and permission matrix** 

### **Sign-in sequence** 

- Flutter completes Google sign-in through Firebase Auth. Send Firebase ID token as Bearer authorization; backend verifies signature, issuer, audience, expiry and revocation where required. Do not accept a client-provided identity or email as proof. 

- Map verified Firebase UID to one internal UUID; record provider identity, unique provider subject and project. Email is profile metadata, not an account key. Upsert profile once; preserve invite token through login. 

- Firebase manages token refresh; Dio retries one 401 after refresh, then signs out. Backend also checks disabled account and session status. Implement per-device registered sessions with revocation checks; global logout revokes Firebase refresh credentials. 

- On iOS, Google-only is a release risk under Apple guideline 4.8. Keep Android Google-only; propose an equivalent Apple sign-in option for iOS before store submission, unless a valid exception is confirmed. Link accounts only with verified ownership; never merge by matching email alone. 

|**Role**|**Allowed / denied**|
|---|---|
|Member|Access own personal records and authorized scopes; create eligible expenses and<br>payment claims.|
|Group admin|Delegated member/invite controls; no unrestricted private data or receiver<br>impersonation.|
|Group owner|Group settings, transfer, archive, authorized corrections with reason; no silent<br>debt removal.|
|Receiver|Only named receiver may confirm or reject claim; both parties approve confirmed<br>reversal.|
|Support staff|Case-scoped access and resolution facilitation; no ledger overrides.|
|Platform admin|Operational supervision, suspension, roles and audit; MFA and reason required.|



Admin login uses separate staff identity/claims and server-maintained roles; consumer tokens cannot gain admin capabilities. Staff MFA provider and recovery policy remain release decisions. Invite tokens are high-entropy, hashed at rest, revocable and expiring. 

TDD v1.0 — engineering review draft    4 

INDIA-FIRST EXPENSE SHARING   /   TECHNICAL DESIGN 

## **5. Ledger and logical database architecture** 

Use immutable ledger events and entries, with current expense and claim projections. Amounts are integer paise (BIGINT); API amounts serialized as decimal integer strings to avoid JavaScript precision loss. Internal arithmetic uses BigInt. Currency is INR only for MVP. Store UTC instants and explicit local expense dates. 

|**Entity group**|**Key records and constraints**|
|---|---|
|Identity / scope|users, identities, sessions, friendships (unique unordered pair), scopes, groups,<br>memberships (unique scope/user), invites.|
|Financial|expenses, expense_versions, expense_payers, expense_shares, ledger_events,<br>ledger_entries, obligation_edges, scope_balances, settlement_claims,<br>claim_reversal_approvals.|
|Private / scheduled|personal_entries (owner), categories, schedules, occurrences (unique<br>schedule/local date).|
|Reliability|idempotency_keys (actor/operation unique), scope_changes, jobs, outbox,<br>notifications, device_tokens.|
|Operations|attachments, export_jobs, disputes, tickets, admin_roles, audit_entries,<br>preferences.|



### **Calculation contract (BR-15–23)** 

Validate sum(paid) = total = sum(shares). Equal, percentage (10,000 basis points) and positive ratio weights use largest remainder; stable ascending member ID breaks ties. Exact shares must reconcile without adjustment. Net expense delta = paid − share. A confirmed repayment adds amount to debtor and subtracts it from receiver. Every event must sum to zero. 

Simplified suggestions greedily match largest residual debtor and creditor, then stable ID. Direct mode stores deterministic expense obligation edges, offsets opposing edges and removes cycles as documented in BR-23. Suggestions never create postings. Scopes are isolated. 

### **Atomic write** 

Begin transaction; lock scope then targeted record; resolve operation ID/payload hash; validate membership, revision and reservation; append event/entries; refresh balances/edges and revision; assert zero sum; append change and outbox; commit. Reversal negates original exact deltas once; expense replacement reverses and reposts in one transaction. Index scope/date, event/scope sequence, membership user and claim status. Full DDL, ERD and physical indexes are next deliverables. 

TDD v1.0 — engineering review draft    5 

INDIA-FIRST EXPENSE SHARING   /   TECHNICAL DESIGN 

## **6. Settlement and recurring execution** 

|**Transition**|**Server behavior**|
|---|---|
|Initiated → pending|Payer submits external payment claim; reserve capacity under scope<br>lock; no ledger change.|
|Pending → confirmed|Named receiver confirms; recheck capacity, other reservations and<br>role; post once with outbox.|
|Pending → rejected /<br>cancelled|Release reservation; preserve history; never mark funds refunded.|
|Pending → needs review|After stale obligation or proposed seven days, release reservation and<br>notify both users; reconcile before retry.|
|Confirmed → reversed|Both parties approve compensating event; no bank refund or fund<br>movement.|



Example: 1,000 debt, claim 400. Confirmed outstanding remains 1,000, available to claim₹ ₹ ₹ becomes 600. After confirmation outstanding becomes 600. Pending reservations simulate₹ ₹ transfers deterministically on confirmed residual net or direct edges. Revalidate after corrections; invalid claim enters review rather than changing amount. 

UPI: display receiver-provided unverified ID, name and amount; use a compatible external app only after review. If unsupported, copy details/manual fallback. No bank PIN, direct bank verification, wallet or automatic confirmed state. Return codes and screenshots are not proof. Validate Android/iOS hand-off on real devices. 

### **Recurring expense jobs (BR-40–43)** 

Store schedule timezone (default Asia/Kolkata), anchor day, cadence, start/end, template and revision. Worker polls due schedules, claims jobs with lease, and inserts one occurrence per local date using a unique key. Monthly 31st anchors to last day in short months, then restores 31st; yearly Feb 29 uses Feb last day in non-leap years. 

Due occurrences are drafts, never auto-posted or auto-paid. After downtime generate missed individual drafts; validate membership, pause invalid schedules, and notify creator. Existing occurrence drafts are not rewritten by edits. Resume defaults to next future date. 

### **Household and private records** 

Household UI uses same group ledger and recurrence templates. Personal income/expense is strictly owner-only, outside shared ledger. Reports separate group spend, allocated share and confirmed repayment; group exports never include personal entries. 

TDD v1.0 — engineering review draft    6 

INDIA-FIRST EXPENSE SHARING   /   TECHNICAL DESIGN 

## **7. API contract and offline synchronization** 

|**Endpoint family (illustrative /v1)**|**Core behavior**|
|---|---|
|POST /auth/bootstrap; GET /me|Verified UID mapping, session, profile/setup status.|
|/friends; /groups; /invites|Create, list, accept/revoke, membership/owner changes;<br>scope guarded.|
|/scopes/{id}/expenses|Preview, post, list, edit/reverse; revision and operation key.|
|/scopes/{id}/balances; /claims|Derived balances, available claims, submit,<br>confirm/reject/reverse.|
|/personal; /schedules; /reports|Owner/scope filtering, draft review and CSV exports.|
|/attachments; /devices; /sync|Signed upload/read, push token register, cursor changes.|
|/admin/*; /support|Staff RBAC, case-scoped access, audit and job retry.|



JSON: UUID, ISO-8601 UTC timestamp, local date YYYY-MM-DD, amountPaise string and revision integer. Write requests carry Idempotency-Key and expectedRevision. Responses include data and requestId; errors include code, message, fieldErrors and currentRevision where authorized. 400 invalid input, 401 auth, 403 denied, 404 absent/hidden, 409 version/operation conflict, 422 business-rule conflict, 429 limit, 503 retryable. 

### **Offline contract (M47, BR-48)** 

- Drift tables: cached entities, scope revisions, cursor, drafts, pending_ops and attachment queue. Partition by account; protect sensitive cache and purge on logout or discovered revocation. 

- Read cached data with last-sync label; create local drafts freely. Pending writes retain UUID operation ID and expected server revision. Never show a draft or offline payment as confirmed. 

- Reconnect: refresh auth and authorized scopes; pull changes by monotonic cursor, including tombstones; push eligible drafts sequentially per scope using same operation key. Apply authoritative response and pull again; full snapshot if cursor expired. 

- 409 or permission loss: stop affected operation, show current state/review or discard, never silently replay a changed financial intent. Acknowledge only committed server result. Retry 429/503/network errors with backoff and jitter. 

TDD v1.0 — engineering review draft    7 

INDIA-FIRST EXPENSE SHARING   /   TECHNICAL DESIGN 

## **8. Receipt storage, notifications and reporting** 

### **Private receipt lifecycle** 

- User chooses image, compresses locally, validates proposed JPEG/PNG and 5 MB limit. API authorizes scope/owner and creates staged attachment UUID, random object key, expected size/type and expiry. Do not put names or UPI IDs in keys. 

- API signs short-lived PUT; client uploads directly to private R2. Finalize endpoint reauthorizes and checks actual object size, file signature and type; quarantine unsafe content and reject mismatches. Mark verified before associating receipt with record. Clean up orphaned/staged objects. 

- Downloads request a fresh short-lived GET URL after checking current membership or personal ownership. Treat URL as bearer capability: a previously issued URL may remain usable until expiry; choose brief expiry and avoid logs. No public bucket. 

- Receipts optional; upload failure may retry without duplicating expense or save without receipt. CSV export is a private staged job with scope/date filters; reauthorize download; escape spreadsheet formula injection. 

### **Push delivery** 

Ledger or membership transaction inserts outbox event. Worker claims event with lease, creates recipient notification rows (unique event/recipient/type), then sends through FCM, which uses APNs for Apple devices. Store device token per user/device; rotate on refresh, deactivate on logout or permanent FCM error. Retry transient failures, use dead-letter/review state for exhausted attempts. 

Push is best effort and may duplicate; UI dedupes notification ID and fetches detail after authorization. No receipt link, UPI ID or sensitive amount in default lock-screen payload. In-app inbox remains authoritative. Local notifications support foreground display; reminder scheduling uses durable backend jobs, not only device timers. 

### **Report semantics** 

Filter active posted expense versions by local date. Group spend excludes repayments; own share differs from amount paid; current balance is all-time. Personal cashflow is income minus private expenses. Include own allocated shared spend only in separately labeled view. Exports recheck current scope access. 

TDD v1.0 — engineering review draft    8 

INDIA-FIRST EXPENSE SHARING   /   TECHNICAL DESIGN 

## **9. Admin, security and privacy** 

|**Control**|**Implementation requirement**|
|---|---|
|Access control|Default deny; verify membership/owner for object IDs, staff roles for /admin.<br>Reject cross-scope references inside commands; test IDOR.|
|Sessions and secrets|TLS; verify Firebase tokens, revocation and actor status. Server-only<br>credentials, least privilege DB roles, secret rotation, MFA for staff.|
|Input and abuse|DTO validation, bounded pagination/amount/file limits, rate-limit sign-in,<br>invites and reminders; parameterized queries.|
|Audit and integrity|Immutable event and audit history; actor, reason, request ID, UTC time and<br>target. No financial admin overwrite. Redact tokens/PII from logs.|
|Privacy|Private tracker and files; minimal PII; explicit notification settings; account<br>access/export/deletion workflow; define retention with legal review.|
||Drift account isolation; platform secure storage for app-owned keys, Firebase|
|Mobile storage|SDK for auth persistence; assess encrypted SQLite and secure key storage<br>before release.|



### **Admin panel** 

A01–A08 cover staff login, operations metrics, user suspension/reinstate, group metadata, casescoped support/disputes, job/notification retry, role/feature settings and append-only audit. Use reason/approval for elevated changes; suspension restricts access without rewriting debt. Staff cannot impersonate receiver or inspect personal entries by default. 

### **Incident and deletion handling** 

On ledger mismatch freeze affected scope writes, preserve evidence, alert operations and reconcile projections from authoritative events. Do not modify history to force a balance. For account deletion reauthenticate, explain obligations, purge personal data according to approved retention and minimize shared history identity. Route unresolved disputes to support; do not silently waive debt. 

Release gate: privacy notice, retention/deletion policy, store disclosures, permission rationale and threat-model review. No claim of regulatory compliance until reviewed. 

TDD v1.0 — engineering review draft    9 

INDIA-FIRST EXPENSE SHARING   /   TECHNICAL DESIGN 

## **10. Infrastructure, environments and operations** 

|**Environment**|**Design**|
|---|---|
|Local|Docker Compose PostgreSQL, API/worker, mock push/storage; Firebase dev<br>project; seed fixtures.|
|Staging|Separate DB, bucket, credentials and test Firebase project; signed test builds; no<br>live user data.|
||VPS reverse proxy/TLS, API + worker processes, PostgreSQL private network,|
|Production|admin web; R2, Firebase external. Firewall exposes only HTTPS and restricted<br>administration.|



### **Cost and capacity assumptions** 

For 1,000 monthly active users, earlier budget was 670–₹ ₹1,250/month, with 1,500 planning₹ allowance. Start with a proposed 2 vCPU / 4 GB RAM VPS and measure real usage; not a provider quotation or verified capacity. Receipt storage estimate: 1,000 users × 5 compressed 200 KB receipts ≈ 1 GB/month added; storage accumulates. FCM no direct messaging fee; other service usage and taxes may apply. 

### **Build and release** 

- GitHub Actions: format/lint, unit and integration tests, Prisma migration validation, container build and dependency scan. Deploy staging, smoke test, manual production gate; use forward-compatible expand/contract migration and rollback application image. 

- Daily encrypted database backup to off-host storage; proposed seven daily plus four weekly restore points. Restore drill monthly and before risky migrations; target RPO 24h and RTO 4h initially, not an SLA. R2 inventory and recovery policy separate from database snapshots. 

- Structured logs with request ID, API latency/error rate, DB connections, slow queries, disk, worker lag, oldest job, push failures, ledger integrity and backup age. Health endpoints separate liveness and readiness. 

Scale when sustained CPU/IO/connection pressure, backlog or SLO breaches appear: separate managed PostgreSQL/off-host worker, add API replicas, then consider Redis/BullMQ only if polling becomes bottleneck. Single VPS is a launch cost trade-off and single point of failure. 

TDD v1.0 — engineering review draft    10 

INDIA-FIRST EXPENSE SHARING   /   TECHNICAL DESIGN 

## **11. Testing, release gates and delivery plan** 

|**Test area**|**Minimum acceptance**|
|---|---|
|Money and ledger|BR-15–23 fixtures, property-based sum/rounding tests, multi-payer/excluded<br>payer, exact invalid totals, reverse and correction.|
|Concurrency|Simultaneous claims, duplicate confirmation, same idempotency key changed<br>payload, stale revisions, worker retry, transaction rollback.|
|Access and privacy|Cross-scope/object access, personal owner isolation, expired invite, role<br>escalation, suspended account, revoked tokens, private receipts.|
|End-to-end|Login/invite, groups, posting, partial settlement, UPI cancel, claim<br>confirmation, recurring short month, CSV filters, offline conflict.|
|Resilience|Network loss, push failure, process kill mid-job, restore from backup, cursor<br>reset, orphan attachment cleanup.|
|Performance|Proposed pilot: 50 concurrent simulated users; p95 read < 500 ms and write <<br>800 ms excluding external file/identity; no ledger mismatch. Tune against real<br>usage.|



### **Implementation dependency order** 

1 Foundation: repositories, environment, auth, schema migrations and CI. 2 Friends/groups and permissions. 3 Pure calculation engine, ledger, expense API and tests. 4 Settlement, reservation and reversals. 5 Mobile offline, receipts and push. 6 Personal, recurrence, flatmates and reports. 7 Admin and operations. 8 Integration testing, beta feedback and store release. 

### **Go/no-go** 

No release with failed ledger invariants, unresolved P0/P1 security or payment-status defects, missing restore test, or incomplete privacy/store review. Confirm Google flow on Android and compliant iOS identity option, real-device UPI fallback, receipt access control and admin MFA. Pilot with trusted roommates; validate activation, error rate, settlement completion and notification opt-out without collecting unnecessary financial detail. 

Estimates remain planning-only until database and API contracts are reviewed. Figma is on hold; implement navigation and screen states from v2 spec, then confirm UI before production. 

TDD v1.0 — engineering review draft    11 

INDIA-FIRST EXPENSE SHARING   /   TECHNICAL DESIGN 

## **12. Decisions, references and next deliverables** 

|**Decision state**|**Items**|
|---|---|
|Confirmed|Google initial sign-in; no OTP; MVP core; advanced AI, business tools and<br>subscriptions deferred.|
|Selected architecture|Flutter/Riverpod, Drift, NestJS, PostgreSQL/Prisma, R2, FCM, VPS,<br>Next.js admin.|
|Proposed / validate|INR, English-first, 5 MB receipts, 10 lakh expense max, seven-day claim<br>₹<br>review, direct-mode cycle policy, month anchors, reminder caps, retention,<br>MFA and cache encryption.|
|Release dependency|Resolve iOS login guideline; validate UPI app handoff, hosting load,<br>recovery targets and legal/privacy requirements.|
|Deferred|Guest/member web, bank verification, wallet, import, specialized<br>deposit/proration, advanced reports, AI/OCR, monetization.|



### **Project reference documents** 

India_First_Expense_Sharing_PRD.docx (v1.0); India_First_MVP_Screen_Wise_Requirements_v2.docx (M01–M47, A01–A08); India_First_MVP_Business_Rules_and_Calculations_v2.docx (BR-01–50, T01–32). Use v2 for current behavior. 

### **Official technical references** 

<u>Apple App Review Guidelines, §4.8 Firebase token validation Firebase session revocation Cloudflare R2 signed access</u> 

### **Next deliverables** 

Produce physical PostgreSQL schema and ER diagram with constraints, example ledger migrations and seed fixtures; then OpenAPI specification with request/response examples and error catalog. Finalize sync protocol, infrastructure provider and implementation estimates during engineering review. 

TDD v1.0 — engineering review draft    12 

