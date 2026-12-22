**INDIA-FIRST EXPENSE SHARING** 

# **Runtime architecture** 

One financial write authority; managed identity, storage and push services remain outside the VPS. 



<!-- Start of picture text -->
Flutter Android / iOS Next.js admin web Firebase Auth<br>Riverpod, Drift, Dio Staff roles + MFA Google Sign-In<br>Drafts + authorized cache Operational / support UI Verified ID token<br>Bearer token / REST<br>Verify token<br>Staff API<br>Upload / GET<br>Cloudflare R2 NestJS API SQL tx PostgreSQL<br>Private receipt / CSV bucket REST / guards / modules Ledger, balances, claims<br>Sign / verify<br>Time-limited signed access Ledger commands + queries Membership, metadata, jobs<br>Reverse proxy / HTTPS Transactional outbox<br>Lease / updates<br>Durable job<br>Durable job worker Firebase FCM / APNs<br>Outbox, reminders, recurrence Remote push delivery<br>Exports / reconciliation Best effort; no ledger writes<br>Send<br>DB-backed lease + retry<br><!-- End of picture text -->

**Trust boundary:** Only API and worker access the DB. All financial commits happen in PostgreSQL transactions. VPS hosts API, worker, admin and PostgreSQL for MVP; separate them when measured load demands it. 

TDD v1.0  /  Engineering review draft  /  22 December 2026 

1 / 3 

**INDIA-FIRST EXPENSE SHARING** 

# **Financial posting and settlement** 

Expense and settlement commands share one scope lock, validation and immutable posting path. 

**Expense / correction External payment claim Receiver decision** Authorized submit + preview Payer reports transfer Confirm receipt / reject Operation ID and expected revision Pending claim reserves capacity Return code is not evidence **Validate & lock scope Pending reservation Confirmation authorization** claim Check actor, revision, idempotency Recheck eligible remaining debt Named receiver only Positive amounts and membership No ledger change Revalidate claim under scope lock Reject/cancel/stale releases reserve confirmed only expense 

**Immutable ledger transaction Authoritative result After commit** Append balanced event + entries Confirmed balances / revision Worker sends FCM notification Update balances and edges Expense spend excludes repayments In-app inbox + retry / dedupe Append change + outbox; commit Return same result for replay Push failure never rolls back ledger 

**Correction:** reverse exact old entries and append replacement atomically; confirmed repayments remain. **Invariant:** sum(event deltas) = 0; no cross-group netting; no confirmed posting from an offline draft or UPI result. Rejected, cancelled, stale, and unconfirmed claims never change posted balances. Reversal requires both parties. 

TDD v1.0  /  Engineering review draft  /  22 December 2026 

2 / 3 

**INDIA-FIRST EXPENSE SHARING** 

# **Offline sync, receipt upload and notifications** 

Three independent paths: only server acknowledgement confirms a financial write. 

## **01  Offline sync** 

**Drift draft** Cached scope revision Pending op UUID 

Retain operation ID; do not confirm locally. 

**Reconnect NestJS command** Refresh auth Check role / revision Pull cursor + tombstones Idempotent transaction 

**Apply result** Sync authoritative data 409: review / discard 

**02  Receipt flow** Private object, scoped short-lived access. 

**Pick + compress** JPEG / PNG 5 MB proposed limit 

## **03  Notification flow** 

**PostgreSQL event** Outbox in same tx Commit before dispatch 

**Authorize URL** Private staged object Scoped signed PUT 

Durable event; delivery is best effort. 



<!-- Start of picture text -->
Worker<br>Lease + retry<br>Inbox deduplication<br><!-- End of picture text -->

**Upload to R2** Direct upload Finalize + validate 

**FCM / APNs** Minimal push payload Handle expired tokens 

**Link metadata** Verified receipt ID GET URL after auth 

## **Flutter inbox** 

Tap → authorize detail Local display / dedupe 

**Error recovery:** stale write → conflict review; invalid upload → retry or omit; failed push → retry / in-app inbox. 

TDD v1.0  /  Engineering review draft  /  22 December 2026 

3 / 3 

