INDIA-FIRST EXPENSE SHARING  /  BUSINESS RULES 

# MVP Business Rules and Calculation Engine 

India-first expense sharing application Version 2.1, 22 December 2026 Prepared for Suraj Amrutkar 

### **Purpose** 

Define the behavior that every Flutter screen, backend service and test must follow. Use this companion to the original PRD v1.0 (sections 8–9) and the updated India_First_MVP_Screen_Wise_Requirements_v2.docx (M01–M47, A01–A08). This is a proposed engineering contract, not implemented software. 

### **Scope and decisions** 

Confirmed: Google Sign-In, no OTP; no advanced AI, business management, subscription pricing or revenue features in MVP. Working scope: INR, friends/groups, manual receipts, four split algorithms, multiple payers, settlements, recurring expenses, private personal tracking, basic flatmate management, reports and admin. UPI hand-off is optional and not bank-verified. 

### **Core principle** 

The application maintains an explainable shared-expense ledger. It does not hold, move or verify money independently. A payment changes the ledger only on the receiver's word: either the receiver confirms the payer's claim, or the receiver records the receipt themselves (BR-26a). Store every monetary amount as whole paise; every shared ledger event must sum to zero. 

### **Changes in version 2.1** 

Added BR-26a: the receiver may record a payment they received (cash, UPI or bank). It posts at once because the receiver is the party who would confirm it. Updated the core principle, the settlement introduction and state table, BR-29, and QA fixtures T33–T34. The matching screen change is in M24/M25 of the Screen-wise Requirements. 

### **Contents** 

|**Section**|**Coverage**|
|---|---|
|1–2|Identity, roles, membership, invitations, expense validation|
|3–4|Split formulas, rounding, multiple payers and worked examples|
|5|Ledger, balance calculation, debt simplification|
|6–7|Payment claims, UPI, pending reservations and conflicts|
|8|Reversal, disputes, corrections and edge cases|
|9–10|Recurring, flatmate, personal tracking, reporting and operations|
|11–12|QA test matrix and open decisions|



MVP v2.0, engineering review draft     1 

INDIA-FIRST EXPENSE SHARING  /  BUSINESS RULES 

## **1. Identity, roles and membership** 

**BR-01 (M01–M04) —** Resolve Google identity using verified issuer/subject from backend token validation, not editable email. Unique provider identity; retry sign-in without duplicate user. An expired session denies writes. No OTP or required mobile number. 

**BR-02 (M03, M43) —** Display name required and trimmed. Optional avatar and UPI ID, with format validation only. UPI ID is not proof of ownership. Reauthentication for account deletion or sensitive changes. 

**BR-03 (M07–M09) —** Friendship is a unique unordered pair of user IDs; no self-invite. Pending invitation is not membership. Block/mute limits contact and notifications, not recorded obligations. 

**BR-04 (M04, M11–M14) —** Group creation atomically creates owner membership. Invite tokens are expiring, revocable and scoped; accepting twice returns same membership. No anonymous financial writes or public user directory. 

**BR-05 (M13–M15) —** Only active, authorized participants may create expenses; group owner can delegate admin controls. New members do not automatically inherit old expense shares. Historical member records survive departure subject to privacy policy. 

|**Action**|**Authorized actor**|
|---|---|
|Create expense|Active member in authorized scope|
|Edit / reverse expense|Creator or owner-authorized correction, with reason and audit|
|Invite / revoke|Owner or delegated group admin; friend owner of link|
|Transfer owner / archive|Group owner; new owner must accept transfer|
|Confirm settlement|Named receiver only; payer reports payment|
|View private tracker|Record owner only|
|Support / platform admin|Restricted case access; never silent financial edits|



**BR-06 —** Leave/remove only after all relevant posted obligations, unresolved claims and disputes are resolved. Transfer ownership first. Archive only when group is fully settled and no open claim/dispute; restore requires authorized owner. Archived groups cannot accept normal financial writes. 

MVP v2.0, engineering review draft     2 

INDIA-FIRST EXPENSE SHARING  /  BUSINESS RULES 

## **2. Expense creation and validation** 

A shared expense records who paid a real expense and who benefited. It is not a payment request, group wallet or personal cash balance. Direct friend expenses use a canonical two-user scope; group expenses use the group ID and INR. 

|**Field / rule**|**Server acceptance criteria**|
|---|---|
|BR-07 Amount|Positive integer paise; proposed maximum 10,00,000 per expense. Reject<br>₹<br>negative, zero, excessive precision, unsupported currency, overflow.|
|BR-08 Description/date|Trim nonempty title; proposed 1–120 characters. Valid local calendar date,<br>no future posting (future recurrence remains draft).|
|BR-09 Payers|At least one eligible payer, each positive contribution; sum equals total.<br>Payer may be excluded from consumption.|
|BR-10 Participants|At least one selected beneficiary; unique member IDs; excluded share is<br>zero; no removed member on new expense.|
|BR-11 Split|Use supported method with reconciled nonnegative shares. Exact/percent<br>can explicitly assign zero; weights of selected participants positive.|
|BR-12 Receipt|Optional private attachment; proposed 5 MB per image, JPEG/PNG. Verify<br>actual file type; failure permits retry or save without receipt.|
|BR-13 Category and<br>notes|Category from valid catalog (Other default); notes optional; proposed<br>maximum 1,000 characters. Escape untrusted text.|
|BR-14 Idempotency|Unique client operation ID per actor; same payload replay returns original<br>result; changed payload under same ID rejected.|



### **Expense workflow** 

Select scope → enter amount/title/date → choose payers → select participants → choose split → attach optional receipt → review server-calculated shares → confirm → atomic posting → notify relevant members. A local draft, pending upload or failed request contributes zero to confirmed reports. 

Defaults: payer = current user; participants = active members; equal split. Recompute preview after any amount/membership/method change; never silently overwrite custom amounts. Invalid totals disable confirmation. Server remains authoritative. 

MVP v2.0, engineering review draft     3 

INDIA-FIRST EXPENSE SHARING  /  BUSINESS RULES 

## **3. Expense split algorithms** 

Let T be the total in paise; P the amount member i paid; S the allocated expense share. Coreᵢ ᵢ rule: sum(P ) = T = sum(S ). Nonparticipants may pay, but have S = 0. Use integer arithmeticᵢ ᵢ ᵢ (BigInt or equivalent) even in intermediate products. 

|**Method**|**Formula / validation**|**Worked example**|
|---|---|---|
|BR-15 Equal|Weight = 1 per selected participant. Divide T<br>by count; distribute residual paise.|1,200 / 3 = 400 each.<br>₹<br>₹|
|BR-16 Exact<br>(unequal)|User inputs each share in paise; sum exactly T.<br>No automatic rescaling.|1,000: A 500, B 300, C<br>₹<br>₹<br>₹<br>200.<br>₹|
|BR-17<br>Percentage|Store percentage in basis points (1% = 100);<br>sum = 10,000. Share = T × bps / 10,000,<br>rounded as below.|2,000 at 50/30/20% =<br>₹<br>1,000/600/400.<br>₹|
|BR-18 Shares /<br>ratio|Positive integer weights. Share = T × weight /<br>sum(weights), rounded as below.|1,200 at 2:1:1 = 600/300/300.<br>₹<br>₹|



### **BR-19 Deterministic rounding** 

For equal, percentage and shares: compute numerator = T × weight; base = numerator DIV total_weight; remainder = numerator MOD total_weight. Sort by descending remainder then ascending stable member ID, and add one paise to each of the first T − sum(base) eligible members. 

Example 100 / 3: exact rational allocation is 3,333⅓ paise. Base 3,333 each; remainder 1 paise₹ to earliest stable ID. Final 33.34 + 33.33 + 33.33 = 100.00. 0.01 / 3 becomes 0.01, 0,₹ ₹ ₹ ₹ ₹ ₹ ₹ ₹0; show the result explicitly. 

### **Boundary rules** 

Never round manually entered exact amounts or payer contributions. Do not use binary floating point for money or basis points. Reject duplicate IDs, invalid weights, empty participant selection and mismatched totals. Persist input method, parameters, allocated results and algorithm version. 

Item-by-item allocation, tax/discount allocation, automated receipt extraction and advanced adjustment split are deferred. 

MVP v2.0, engineering review draft     4 

INDIA-FIRST EXPENSE SHARING  /  BUSINESS RULES 

## **4. Worked expense examples** 

### **Example A: dinner, single payer** 

Suraj pays 2,400 for four friends. Everyone consumes 600. Positive net means receive;₹ ₹ negative means owe. 

|**Member**|**Paid ( )**<br>**₹**|**Share ( )**<br>**₹**|**Net ( )**<br>**₹**|
|---|---|---|---|
|Suraj|2,400|600|+1,800|
|Rahul|0|600|−600|
|Amit|0|600|−600|
|Rohit|0|600|−600|
|Total|2,400|2,400|0|



### **Example B: multiple payers** 

A pays 900, B 300 for a 1,200 event with equal consumption by A/B/C. Payer selection is₹ ₹ ₹ independent of participants. 

|**Member**|**Paid ( )**<br>**₹**|**Share ( )**<br>**₹**|**Net ( )**<br>**₹**|
|---|---|---|---|
|A|900|400|+500|
|B|300|400|−100|
|C|0|400|−400|
|Total|1,200|1,200|0|



### **Example C: payer excluded** 

A pays 900 for B and C only. Each beneficiary owes 450; A owes nothing for consumption₹ ₹ and receives 900. If A is selected as the sole beneficiary and sole payer, net is zero, but the₹ expense remains recorded. 

### **Example D: household unequal rent** 

Rent 32,000, A pays the landlord. Exact shares A 10,000, B 8,000, C 7,000, D 7,000.₹ ₹ ₹ ₹ ₹ Balances: A +₹22,000, B −8,000, C/D −7,000. Room-specific amounts are entered manually;₹ ₹ deposit and partial-month calculations are not specialized MVP features. 

### **Example E: sequential expense** 

A pays 1,000 for A/B equally (A +500, B −500); B later pays 600 equally (B +300, A −300).₹ ₹ Net A +₹200, B −200; group spend 1,600. B’s confirmed 200 payment clears balances but₹ ₹ ₹ spend stays 1,600.₹ 

MVP v2.0, engineering review draft     5 

INDIA-FIRST EXPENSE SHARING  /  BUSINESS RULES 

## **5. Ledger, balances and simplification** 

**BR-20 Ledger events —** Expense member delta = P − S . Settlement D pays C amount A:ᵢ ᵢ debtor delta +A, creditor delta −A. Reversal posts exact negation. Each scope event sums to zero; group/direct scopes never implicitly offset. 

**BR-21 Dashboard —** For each authorized scope compute member net N from posted events. You owe = sum(max(−N,0)); owed = sum(max(N,0)); net = owed − owe. Do not double-count friends represented in groups. Pending claims shown separately. If direct mode has gross pair obligations, label those in scope detail separately, not as net. 

**BR-22 Simplify on —** Pair net-negative debtors with net-positive creditors, sorted by magnitude descending then stable ID. Suggest min(debt, credit), subtract, repeat. At most n−1 transfers for n nonzero members; no guarantee of global minimum. Suggestions are derived, never ledger edits. 

**BR-23 Simplify off (proposed) —** For each expense net delta, match debtors to creditors deterministically within that expense; store directed obligation edges. Reduce opposing edges. For a confirmed settlement add the inverse edge (including prior simplified transfers), reverse stored edges on corrections. Remove circular obligations deterministically: find cycle in stable ID order, subtract smallest edge from all edges on cycle, repeat. This preserves every member net and avoids pointless cycles, but does not reroute ordinary chains. Direct mode may require more transfers. 

**Example: simplification avoids extra transfers** 

|**Original obligations**|**Net balances**|**Suggested payment**|
|---|---|---|
|B owes A 500; C owes B 500<br>₹<br>₹|A +500, B 0, C −500|C pays A 500<br>₹|



With simplification off, C pays B and B pays A. B’s net is zero but has both gross payable and receivable. In simplified mode only C pays A. If C pays A and receiver confirms, inverse edge A→C closes the cycle; all balances become zero. History still shows original expenses and actual payment. 

Do not label direct mode “all settled” while nonzero edges remain. Block mode toggle during unresolved claims/disputes. Rebuild and compare both net and edge-derived balances periodically. 

MVP v2.0, engineering review draft     6 

INDIA-FIRST EXPENSE SHARING  /  BUSINESS RULES 

## **6. Settlement workflow and state machine** 

M25–M29. A settlement is recorded external repayment; funds never pass through our app. Usually the debtor chooses the current eligible receiver and a scope (direct or group), then full or partial amount, and the receiver confirms. Alternatively the receiver records a payment they received from an eligible debtor (BR-26a). 

|**State**|**Trigger / actor**|**Balance effect**|
|---|---|---|
|Initiated|Payer opens external payment app|None|
|Pending<br>confirmation|Payer asserts payment completed|None; reserve claim|
|Confirmed|Receiver confirms receipt, or receiver records a receipt<br>(BR-26a); server validates and commits|Debtor +A, receiver<br>−A|
|Cancelled|Payer cancels before claim; pending withdrawal only<br>with no receipt confirmation|None; release<br>reservation|
|Rejected / disputed|Receiver denies receipt or claim needs review|None for unconfirmed<br>claim|
|Expired / needs<br>review|Pending claim exceeds age or becomes stale|None; retain record;<br>review before paying<br>again|
|Reversed|Authorized compensating event after confirmed<br>settlement|Exact opposite of<br>confirmed event|



**BR-24 Full/partial —** If debt 1,000, partial 400 confirmed → 600 remains. Full 600₹ ₹ ₹ ₹ confirmed → zero. Reject amount greater than current available obligation. No overpayment/advance in MVP. 

**BR-25 UPI hand-off —** Display amount, name and optional UPI ID; open compatible external app only after review. Missing ID or unsupported app → copy/manual fallback. Do not collect bank PIN or credentials. Return status, screenshot or reference alone is not bank verification. User declares payment and receiver confirms. 

**BR-26 Cash or bank —** Record externally completed payment with optional reference and date. Same confirmation rules as UPI. Show “receiver confirmed”, not “bank verified”. Failed/cancelled/unknown attempts never post. 

**BR-26a Receiver-recorded payment —** The receiver may record money they received from someone who owes them in the scope (cash, UPI or bank; full or partial; optional date and note). No second confirmation: the receiver is the only party who could confirm it, and the entry can only lower what is owed to them. Amount must be positive and not greater than the debtor's available obligation to the receiver after pending claims (BR-27/BR-28). The debtor's own pending claims are not consumed; the receiver confirms those instead, so one payment is never counted twice. Post with the same atomic sequence as BR-29 (lock scope, idempotency, ledger event, projections, outbox). Record the receiver as actor with reason “Recorded by the receiver”, audit the action and notify the debtor. A debtor can never record a payment as received on the receiver's behalf. Undo follows the same two-party reversal rule as any confirmed settlement. 

A disputed confirmed settlement remains posted until an authorized reversal. A receiver rejection is not a refund; a ledger reversal never sends money. Do not encourage repayment merely because a claim status is unclear. 

MVP v2.0, engineering review draft     7 

INDIA-FIRST EXPENSE SHARING  /  BUSINESS RULES 

## **7. Pending claims, concurrency and reconciliation** 

**BR-27 Reservation —** Pending claims reserve eligibility, not ledger balances. In simplified mode start with confirmed N, simulate pending transfers in creation/ID order (+amount debtor, −amount creditor). Only reserve if debtor is negative, creditor positive and amount ≤ min(abs(debtor), creditor) in the residual vector. Example: debt 1,000; pending 400;₹ ₹ confirmed debt still 1,000; available 600.₹ ₹ 

**BR-28 Direct mode —** Reserve per displayed obligation edge; only eligible positive edge D→C may be claimed. Reserve at most edge amount. New claims cannot exceed residual availability. Apply all pending reservations under same scope lock; no cross-group use. 

**BR-29 Confirmation —** Lock scope and claim; re-read permissions, pending state, current balances and all other valid reservations. Confirm only if claim fits current eligible capacity after other reservations. Atomic event + claim status + ledger entries + outbox. Repeated confirmation returns existing posting. A receiver-recorded payment (BR-26a) passes the same checks in one transaction and is stored as a claim confirmed by the receiver; a retry with the same operation key returns the existing posting. 

**BR-30 Changes during claim —** After expense edit/reversal or membership change, revalidate outstanding reservations in deterministic order. Invalid claim becomes needs review, release reservation, notify both parties. Do not silently reduce the amount, auto reject a real transfer, or prompt duplicate payment. Restore eligibility through approved correction or resolve outside app; retain dispute record. No arbitrary credit posting in MVP. 

**BR-31 Aging —** Proposed 7-day pending review threshold; show reminders with opt-out. On expiry release reservation, retain history, flag possible real transfer; allow review/resubmission only after parties reconcile. A late confirmation needs current eligibility and explicit reactivation. 

### **Atomic financial write sequence** 

Authorize actor → lock scope and target record → check expected revision/idempotency → validate amounts and claims → append events → update derived balances → assert zero sum → commit → deliver notifications from outbox. Any failure rolls back all mutations. Stale requests return conflict and fresh data; no silent retries of altered amounts. 

### **Integrity check** 

Scheduled rebuild from immutable events compares every materialized balance and edge sum to source. On mismatch block affected scope writes, alert operations, reconcile from source via audited repair; never edit historical financial events to force a match. 

MVP v2.0, engineering review draft     8 

INDIA-FIRST EXPENSE SHARING  /  BUSINESS RULES 

## **8. Corrections, disputes and account lifecycle** 

|**Situation**|**Expected behavior**|
|---|---|
|BR-32 Edit unpaid expense|Retain original, append reversal and corrected version atomically.<br>Recompute balances; notify affected members. Require reason and<br>expected revision.|
|BR-33 Edit after settled|Confirmed repayments remain. Example A paid 1,000 split equally; B<br>₹<br>settled 500. Correct bill to 800: B now + 100, A −100. Notify; user<br>₹<br>₹<br>₹<br>₹<br>can settle new debt.|
|BR-34 Full expense<br>reversal|Append negative of original allocation and payer entries. Keep past<br>settlements; reversal may create opposite balances. Reports subtract<br>reversed active expense.|
|BR-35 Mistaken settlement|Both parties approve reversal request; exact opposite of original posting<br>once. Dispute remains visible; no bank refund is triggered.|
|BR-36 Refund / partial<br>expense|Dedicated partial-refund flow deferred. When a genuine original expense<br>is corrected, use versioned replacement for agreed revised payer/share<br>values; retain history. Never label ledger correction as actual refund.|
|BR-37 Exit with debt|Block remove/leave until posted obligations, pending claims and<br>disputes resolved; owner transfer first. Historical member IDs retained<br>with limited display.|
|BR-38 Account deletion|Reauthenticate, explain outstanding obligations and retention; remove<br>personal data per approved privacy policy, retain needed shared history<br>with minimal identity. Do not silently waive debts; route unresolved case<br>to support.|
|BR-39 Dispute|Affected party submits reason; notify counterpart; support sees only<br>authorized scoped case. No balance change solely because dispute<br>opened. Record resolved/rejected outcome and linked corrective event if<br>agreed.|



Confirmed settlement reversal requires a separate authorized operation and idempotency key; archived group resolution requires restore or approved restricted workflow. Platform staff may facilitate resolution, not forge receiver confirmation. All financial changes retain actor, timestamp, scope, event reference and reason. 

MVP v2.0, engineering review draft     9 

INDIA-FIRST EXPENSE SHARING  /  BUSINESS RULES 

## **9. Recurring expenses and flatmate management** 

**BR-40 Schedule —** Daily, weekly, monthly, yearly templates contain scope, payer, participants, amount, method, start/end and local due date. Review-first default: due occurrence creates draft only. No auto payment or automatic ledger posting. 

**BR-41 Calendar —** Use Asia/Kolkata by default; server timestamps UTC, calendar expense date local. Anchor monthly due day: Jan 31 → Feb 28/29 → Mar 31. Yearly Feb 29 → last day of Feb in non-leap years. End date inclusive; no occurrence beyond end. 

**BR-42 Exactly once —** Unique (schedule ID, local occurrence date). Worker retry returns same draft. On outage create missed occurrences as individual reviewable drafts; no automatic posting. Pause stops new generation, skip marks occurrence skipped, resume defaults to next future date. Show past drafts separately. 

**BR-43 Membership/edits —** When payer/participant becomes ineligible, pause schedule and notify creator. Update future occurrences only; existing drafts require explicit review and posted expenses use normal corrections. Only authorized creator/admin can edit schedule; stale version rejected. 

### **Household example** 

|**Bill**|**Amount ( )**<br>**₹**|**4 equal shares ( )**<br>**₹**|
|---|---|---|
|Rent|32,000|8,000|
|Electricity|2,000|500|
|Wi-Fi|800|200|
|Maid|2,500|625|
|Cook|4,000|1,000|
|Groceries|8,000|2,000|
|Water|700|175|
|Total|50,000|12,500|



Rent can instead be unequal using exact amounts; exclude a member from a bill with no benefit. Flatmate dashboard uses the same group ledger and recurring schedule engine, showing recorded spend, shares, due drafts and settlement status. Deposit tracking, landlord automation, proration and dedicated move-out calculation stay deferred. 

MVP v2.0, engineering review draft     10 

INDIA-FIRST EXPENSE SHARING  /  BUSINESS RULES 

## **10. Personal, reporting, notifications and security** 

**BR-44 Personal records —** Only owner reads/writes personal income/expense. Positive amounts stored with explicit INCOME or EXPENSE type. Personal net = income − private expenses; no shared ledger posting. Optional total cost view = private expenses + own allocated shared shares, not group total or settlement amounts. Prevent deliberate duplicate entry via warning, not automatic deletion. 

**BR-45 Reports —** Group spend = active posted shared expense totals within chosen local expense-date range. Member consumption = allocated shares; paid = actual payer contributions; repayment totals separate by confirmation date. Current outstanding = all-time posted scope ledger; date-range income/spend does not redefine outstanding. Reversed and superseded versions excluded from active expense totals. 

**BR-46 Export —** CSV scope and date filters; authorize request and download; expiring private URL. Include decimal INR amounts, record IDs/dates/status, no private personal rows in group exports. Neutralize formula injection in text cells. Expired links require regeneration. 

**BR-47 Notifications —** Notify affected members only after commit; deduplicate event IDs. Reminder proposed cap one per recipient/debtor/scope per day and three per week, quiet hours and opt-out. Deep links recheck authorization. Do not include sensitive financial details in lockscreen payloads by default. 

**BR-48 Offline —** Store drafts and authorized cached data separately; show timestamp/pending badge. On reconnect revalidate membership, revision and totals, reuse operation ID. Stale changes require review. No optimistic confirmed posting. Clear protected data on logout/revocation when detected. 

**BR-49 Admin —** Separate staff sign-in, MFA and role-based access. Suspension restricts user access, never resets balances. Ticket-specific access and audited privileged actions; no unrestricted private spending access or financial record editing. 

**BR-50 Error handling —** Use actionable field errors; unauthenticated → sign in; unauthorized → safe denial; version conflict → refresh/review; retry transient network failures with same operation ID. Avoid revealing whether unknown user IDs or private groups exist. 

MVP v2.0, engineering review draft     11 

INDIA-FIRST EXPENSE SHARING  /  BUSINESS RULES 

## **11. QA acceptance matrix — calculations and settlements** 

The following fixtures are proposed expected results for automated backend tests and UI acceptance. Values are INR unless noted. Every committed event also asserts zero sum, exactlyonce and scope isolation. 

|**ID / test**|**Input or action**|**Expected result**|
|---|---|---|
|T01 Equal|100 / 3<br>₹|33.34, 33.33, 33.33|
|T02 Tiny split|0.01 / 3<br>₹|0.01, 0, 0; stable ID|
|T03 Exact|1,000: 500/300/199<br>₹|Reject, short 1<br>₹|
|T04 Percent|2,000: 50/30/20<br>₹|1,000/600/400|
|T05 Invalid percent|33.33% × 3|Reject 99.99%|
|T06 Shares|1,200; 2:1:1<br>₹|600/300/300|
|T07 Multi-payer|900/300 paid, three shares 400|Net +500/−100/−400|
|T08 Excluded payer|A pays 900, B/C share|+900/−450/−450|
|T09 Invalid amount|0, negative, 1.001 INR|Reject, no posting|
|T10 Partial|1,000 debt, confirm 400<br>₹<br>₹|600 remaining<br>₹|
|T11 Pending|Claim 400, not confirmed<br>₹|1,000 confirmed; 600 available<br>₹<br>₹|
|T12 Overpayment|Claim 601 when available 600<br>₹<br>₹|Reject, no new claim|
|T13 Duplicate confirm|Same claim confirmed twice|One posting only|
|T14 UPI cancelled|Returns from external app|No ledger change|
|T15 Receiver reject|Pending 400 rejected<br>₹|1,000 remains; release reserve<br>₹|
|T16 Correction|Settled 1,000 bill changed to 800<br>₹|Original debtor now +100|
|T17 Simplify|B→A 500, C→B 500|C→A 500 suggested; 1 transfer|
|T18 Scope isolation|Group A +200; group B −200|Owed 200, owe 200, net 0; no auto<br>transfer|



MVP v2.0, engineering review draft     12 

INDIA-FIRST EXPENSE SHARING  /  BUSINESS RULES 

## **12. QA acceptance matrix — workflows and approvals** 

|**ID / test**|**Input or action**|**Expected result**|
|---|---|---|
|T19 Concurrent<br>claims|Two claims 700 on 1,000<br>₹<br>₹|One accepted; other rejected or<br>conflicts|
|T20 Stale claim|Expense edit makes claim too large|Needs review; no automatic posting|
|T21 Reversal retry|Same approved reversal twice|One inverse event|
|T22 Invite reuse|Accept same link twice|One membership|
|T23 Member leave|100 due or open dispute<br>₹|Block exit; preserve history|
|T24 Archive|Any unresolved obligation|Reject archive|
|T25 Recurrence|Jan 31 monthly; next 2 months|Feb last day, Mar 31|
|T26 Worker replay|Same date occurrence twice|One draft; no payment|
|T27 Privacy|Member tries another personal ID|Denied; no record disclosure|
|T28 Reporting|1,200 group spend + 400 settle<br>₹<br>₹|Spend 1,200, repay 400<br>₹<br>₹<br>separately|
|T29 Offline draft|Retry after membership removal|Reject; no posting|
|T30 Admin misuse|Staff attempts balance overwrite|Denied and audited|
|T31 Replay payload|Same operation ID, changed amount|Reject; no new event|
|T32 Permission loss|Receipt download after removal|Denied on new access|
|T33 Receiver records|B owes A ₹1,000 and has a pending ₹300 claim; A records ₹700 received, then retries the same request|One posting of ₹700; B still owes ₹300, covered by the pending claim; recording ₹701 is rejected|
|T34 Wrong side|The debtor tries to record a receipt from the receiver, or the receiver records more than is available|Reject; no claim and no posting|



### **Review decisions before engineering sign-off** 

Approve proposed limits (₹10 lakh; 120/1,000 characters; 5 MB JPEG/PNG), INR scope, directmode circular offsets, seven-day pending claim review threshold, rate limits, monthly/yearly calendar rules and review-first recurrence. Confirm owner correction authority, deletion/retention policy and archive restrictions. Validate external UPI compatibility on target devices; verify iOS sign-in requirements before release. 

Future functionality remains deferred: advanced AI/OCR, subscriptions, pricing, ads, business tools, FX, automated bank reconciliation, wallet, specialized refund/deposit/proration workflows. Build the shared ledger and review the calculation cases before moving on to Figma, database and API contracts. 

MVP v2.0, engineering review draft     13 

