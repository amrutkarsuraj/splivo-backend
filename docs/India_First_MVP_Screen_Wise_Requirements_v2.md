INDIA-FIRST EXPENSE SHARING  /  SCREEN SPECIFICATION 

# MVP screen-wise functional requirements 

India-first expense sharing application Version 2.1 | 22 December 2026 | Prepared for Suraj Amrutkar 

Version 2.1 adds the receiver side of M25 (“I received”, Business Rules BR-26a) and its entry from M24. 

## **Purpose and scope** 

This companion specification refines the original India_First_Expense_Sharing_PRD.docx (v1.0, sections 4–9). Current decisions supersede its earlier OTP and phase assumptions. Screen IDs below are new v2 identifiers for design and QA; sheets, dialogs and tabs count as design surfaces, not necessarily distinct routes. 

**Confirmed —** Google Sign-In; no OTP. Advanced AI, business management, subscriptions, pricing and revenue remain deferred. 

**MVP working scope —** Flutter Android/iOS, friends, shared groups, manual and partial settlements, optional UPI hand-off, personal tracking, recurring expenses, manual receipts, reports, notifications, basic flatmate management and separate admin web. 

**Proposed defaults to approve —** INR only; authenticated join, no anonymous financial writes; direct friend and group balances remain separate; no bank verification or wallet; first release English, language-ready; personal data private. Member web, guest view, imports and PDF exports deferred unless explicitly prioritized. 

## **Navigation and roles** 

Five bottom destinations: Home, Groups, Add, Personal, Profile. Friends from Home; Activity from top notification icon. Add opens Shared expense / Personal expense / Record settlement. Group tabs: Expenses, Balances, Members; group settings and reports in menu. 

Registered member: own personal data and authorized group data. Owner: membership and group controls. Group admin: delegated membership controls. Support and platform admin: restricted, auditable operational access, no silent ledger modification. 

## **Design map** 

Authentication (M01–04); Home/Friends (M05–09); Groups (M10–15); Expenses (M16–23); Settlement (M24–29); Personal/Recurring (M30–35); Flatmates/Reports (M36–40); Activity/Settings (M41–47); Admin (A01–A08). Shared rules and QA checklist follow. 

MVP v2.0, review draft        1 

INDIA-FIRST EXPENSE SHARING  /  SCREEN SPECIFICATION 

## **1. Authentication and onboarding** 

### **M01  Splash and session restore** 

**Entry / UI —** App launch; Brand mark, progress state 

**Behavior / acceptance —** Validate existing session; route to M05 if valid and profile complete, M03 if incomplete, M02 otherwise. Offline cached access only under valid local policy; retry on service failure. 

### **M02  Welcome / Google Sign-In** 

**Entry / UI —** Unauthenticated launch or invite; Continue with Google, privacy notice, terms, help 

**Behavior / acceptance —** Successful identity exchange creates or restores one account using stable provider ID; no OTP. Cancel stays on screen; show retry for network/account errors. Preserve pending invite. 

### **M03  Profile setup** 

**Entry / UI —** New Google account; Display name, optional avatar and UPI ID; INR default; Continue 

**Behavior / acceptance —** Name required and trimmed; no compulsory phone or UPI ID. Validate UPI ID format only, not ownership. Save profile once and resume invite or Home. 

### **M04  Invite landing / join** 

**Entry / UI —** Opened group or friend invite; Authorized preview, Join / Accept, decline, sign-in if needed 

**Behavior / acceptance —** Verify token and expiry on server; authenticated accept is idempotent. Revoked/expired invites show request-new-link action. No financial data for anonymous viewers. 

MVP v2.0, review draft        2 

INDIA-FIRST EXPENSE SHARING  /  SCREEN SPECIFICATION 

## **2. Home and friends** 

### **M05  Home dashboard** 

**Entry / UI —** Signed in / home tab; Payable, receivable, net, group cards, friends shortcut, recent activity, Add 

**Behavior / acceptance —** Totals are confirmed INR ledger balances; pending claims separate; tap totals for M24. Empty state offers Create group or Add friend. Refresh after changes; offline indicator for cached figures. 

### **M06  Global quick add** 

**Entry / UI —** Bottom Add action; Shared expense, personal expense, record settlement **Behavior / acceptance —** Route to M16, M31 or M25. Require scope selection when none is supplied. Cancel preserves previous page. 

### **M07  Friends list** 

**Entry / UI —** Home shortcut; Search, pending invitations, each friend balance, Add friend **Behavior / acceptance —** Show direct and authorized shared-group context without double counting. No public user directory; only own relationships. Empty state invites sharing. 

### **M08  Invite friend** 

**Entry / UI —** Friends list / group members; Expiring link, copy/share, resend/revoke, accept/reject 

**Behavior / acceptance —** Server validates unique relationship, rejects self-invite and exposes only minimal eligible details. OS share; no contact permission required. 

### **M09  Friend details** 

**Entry / UI —** Tap friend; Direct expense timeline, shared groups, balances by scope, Add expense, Settle 

**Behavior / acceptance —** Direct expense defaults to both friends. Do not net different groups automatically. M25 requires a payable scope; blocked/muted status does not erase existing obligations. 

MVP v2.0, review draft        3 

INDIA-FIRST EXPENSE SHARING  /  SCREEN SPECIFICATION 

## **3. Group management** 

### **M10  Groups list** 

**Entry / UI —** Groups tab; Active/archived, search, type filter, group balance, Create **Behavior / acceptance —** Only authorized membership shown; archived read-only. Empty state encourages first group. 

### **M11  Create group** 

**Entry / UI —** Groups / quick action; Name, type flat/home, trip, couple, family, event or custom; INR; optional icon 

**Behavior / acceptance —** Trim required name, server creates owner membership atomically. All group types share same MVP ledger; flat type enables M36. Invite after creation; duplicate submit safe. 

### **M12  Group details** 

**Entry / UI —** Tap group; Total spend, own share, net balance, Expenses / Balances / Members tabs, Add, Settle, menu 

**Behavior / acceptance —** List date/category/payer filters and pending indicators. All totals computed from current authorized scope; settlements excluded from spending. Archived group read-only. 

### **M13  Members and invitations** 

**Entry / UI —** Group Members tab; Member role, confirmed balance, invitation status, Invite, member actions 

**Behavior / acceptance —** Owner/delegated admin invite and revoke; normal members cannot change roles. Remove/leave only when obligations and pending claims resolved; retain history. 

### **M14  Invite group members** 

**Entry / UI —** Members / after create; Share link, expiry, copy, revoke, pending recipients **Behavior / acceptance —** Link scoped to group; server verifies expiry, authorization and duplicate membership. No anonymous posting. M04 handles acceptance. 

### **M15  Group settings** 

**Entry / UI —** Group menu; Rename, type/icon, simplify debts, ownership transfer, archive/restore, leave 

**Behavior / acceptance —** Owner transfer before owner exit. Archive only when no unresolved obligations/claims; no hard delete of financial history. Settings changes audited; simplification changes suggestions, not ledger. 

MVP v2.0, review draft        4 

INDIA-FIRST EXPENSE SHARING  /  SCREEN SPECIFICATION 

## **4. Expense creation** 

### **M16  Add shared expense** 

**Entry / UI —** Add or group/friend detail; Scope, title, amount, date, category, payer, participants, split method, notes, attachment 

**Behavior / acceptance —** Positive INR amount in paise, valid date, authorized scope, at least one payer and participant. Default payer current user; default all active members selected. Save draft or continue to M22. 

### **M17  Select payer(s)** 

**Entry / UI —** Add/edit expense; Single payer or multiple payers; amount per payer; remaining amount 

**Behavior / acceptance —** Payer contributions sum exactly to total. Each payer must be eligible in scope. Payer need not be a beneficiary. Show difference before enabling Apply. 

### **M18  Select participants** 

**Entry / UI —** Add/edit expense; Checkbox list, include/exclude all, share preview 

**Behavior / acceptance —** Require at least one participant. Excluded members owe zero. Do not silently change custom shares when membership changes; prompt review. 

### **M19  Split methods** 

**Entry / UI —** Add/edit expense; Equal; exact amounts (unequal); percentages; integer shares; live totals 

**Behavior / acceptance —** Exact sum = total; percent = 100.00%; positive weights. Server reconciles deterministic remainder. Unequal is the exact amount method, not duplicate algorithm. 

### **M20  Category selector** 

**Entry / UI —** Add/edit expense; Search, recent and defaults (rent, food, utilities, travel, etc.) **Behavior / acceptance —** Choose one category; default Other. No AI category prediction in MVP. 

### **M21  Receipt / attachments** 

**Entry / UI —** Expense or personal entry; Camera/gallery, preview, upload progress, remove **Behavior / acceptance —** Validate file type and proposed 5 MB/file; permission denial allows manual entry. Authorized private access only; OCR deferred. 

MVP v2.0, review draft        5 

INDIA-FIRST EXPENSE SHARING  /  SCREEN SPECIFICATION 

## **5. Expense review, balances and correction** 

### **M22  Expense review** 

**Entry / UI —** Valid M16–21; Amount, payer contributions, participant shares, category, receipt, net changes, Confirm 

**Behavior / acceptance —** Disable repeat submit; server validates membership, scope, integer totals and operation ID. Only server-acknowledged posting changes confirmed balances. Conflict returns to edit. 

### **M23  Expense detail / edit / reverse** 

**Entry / UI —** Expense row; Title, amount, date, payer/share breakdown, receipts, change history, Edit, Reverse, Dispute 

**Behavior / acceptance —** Creator edits or owner-authorized correction with reason. Reverse prior version and post replacement atomically. Reversal needs confirmation and audit; no silent deletion. Notify affected members. 

### **M24  Balance explanation / suggested payments** 

**Entry / UI —** Home totals or group Balances; Payables, receivables, paid, consumed, confirmed repayments, suggested transfers; scope filter 

**Behavior / acceptance —** Show formula and linked events. Suggest debtor-to-creditor pairings from current revision; no cross-group netting. Pending claims separately shown. Zero state: All settled. Settle opens M25: as payer on a row where I pay, or as receiver (record money received, BR-26a) on a row where someone pays me. Rows where someone pays me also offer a reminder (M42). 

### **Calculation rules for design and QA** 

All monetary calculations use integer paise. Each expense requires Σ paid = Σ shares = total. Member net = paid − allocated share; positive means receive, negative means owe. Example: ₹100 split equally among 3 gives 33.34, 33.33 and 33.33. Largest remainder, stable member-₹ ₹ ₹ ID tie-break. 

For a 1,200 expense where A paid 900 and B 300, A/B/C share 400 each: A +₹ ₹ ₹ ₹ ₹500, B − ₹100, C −400. Settling C → A 400 produces C 0 and A +₹ ₹ ₹ ₹100. Group spend stays 1,200.₹ 

MVP v2.0, review draft        6 

INDIA-FIRST EXPENSE SHARING  /  SCREEN SPECIFICATION 

## **6. Settlement management** 

### **M25  Settlement form** 

**Entry / UI —** M24 / friend or group / Add; Debtor, eligible receiver, scope, outstanding, full/partial amount, cash/bank/UPI method. Two sides: “I paid” (choose whom I paid) and “I received” (choose who paid me; date and optional note). When I both owe and am owed in the scope, a switch selects the side. 

**Behavior / acceptance —** Amount positive and not greater than available obligation after pending claims. Recheck server current revision and receiver. “I paid”: receiver confirmation required. “I received” (BR-26a): counts at once after a confirm dialog that says so; the payer is notified; the payer's own pending claims stay for me to confirm in M27 and reduce what I can record. No payment collected in either case. 

### **M26  UPI hand-off** 

**Entry / UI —** UPI selected; Receiver name and optional UPI ID, amount, copy details, open compatible payment app 

**Behavior / acceptance —** Only launch after review; if missing ID/app or unsupported device, show copy/manual fallback. No PIN collection. Returning from external app is not evidence; no automatic ledger entry. 

### **M27  Payment claim** 

**Entry / UI —** Return from hand-off or manual payment; I have paid, amount, date, optional reference, Cancel 

**Behavior / acceptance —** Submit once as pending recipient confirmation. Unknown/cancelled result does not post. Reference optional, no sensitive banking details required. Notify receiver. 

### **M28  Confirm or reject receipt** 

**Entry / UI —** Receiver notification / settlement details; Claim amount, sender, scope, reference, Confirm received / Reject with reason 

**Behavior / acceptance —** Only receiver confirms; verify claim pending and obligation still valid. Atomic, idempotent post exactly once. Reject leaves balance unchanged. Flag disputed claim for follow-up. 

### **M29  Settlement history / details** 

**Entry / UI —** Group or friend history / activity; Status timeline, method, amount, reason, payment reference; dispute/reversal request 

**Behavior / acceptance —** Initiated, pending, confirmed, cancelled, rejected/disputed, reversed. Confirmed corrections use compensating entry with authorization; no overwrite. No bankverified badge for manual claims. 

MVP v2.0, review draft        7 

INDIA-FIRST EXPENSE SHARING  /  SCREEN SPECIFICATION 

## **7. Personal tracking and recurring expenses** 

### **M30  Personal dashboard** 

**Entry / UI —** Personal tab; Income, personal spending, net cashflow, monthly/category filters, private list, Add 

**Behavior / acceptance —** Private access only. Optional shared-share view adds allocated group cost without counting group total or confirmed repayments again. Show personal cashflow separately. 

### **M31  Add personal income/expense** 

**Entry / UI —** M30 or quick add; Income/expense toggle, amount, category, date, notes, attachment 

**Behavior / acceptance —** Positive INR, valid category/date; create only in private tracker. No group ledger posting. Receipt optional; save once. 

### **M32  Personal record detail / edit** 

**Entry / UI —** Personal list; Record details, edit/delete confirmation, receipt 

**Behavior / acceptance —** Owner only. Update personal report after save; remove record according to retention policy. Never notify or show friends. 

### **M33  Recurring schedules** 

**Entry / UI —** Group menu or Personal; List upcoming, active/paused, next occurrence; Add **Behavior / acceptance —** Show only authorized schedules. No auto-debit. Separate schedule from generated expense. 

### **M34  Create / edit recurrence** 

**Entry / UI —** M33; Scope, template, payer/split or personal type, daily/weekly/monthly/yearly, start/end, next preview 

**Behavior / acceptance —** Validate future occurrence, participants, totals, timezone Asia/Kolkata. Default review-first; monthly 31st uses last day in short months. Schedule is not a posted expense. 

### **M35  Recurring detail / occurrence review** 

**Entry / UI —** M33 or due reminder; Upcoming dates, past occurrences, pause/resume/skip, review and post draft 

**Behavior / acceptance —** Unique schedule/occurrence key prevents duplicate generation; membership invalidation pauses draft. Edits affect future runs only. Posting follows normal M22/M31 path. 

MVP v2.0, review draft        8 

INDIA-FIRST EXPENSE SHARING  /  SCREEN SPECIFICATION 

## **8. Flatmates and reports** 

### **M36  Flatmate dashboard** 

**Entry / UI —** Group type Flat/Home; Rent and utilities category totals, this month household spend, member shares, upcoming bills 

**Behavior / acceptance —** Use common group ledger; display confirmed expenses and unpaid claims separately. No dedicated deposit or prorated lease calculations in MVP. 

### **M37  Household bills / rent setup** 

**Entry / UI —** Flatmate dashboard; Bill types rent, electricity, water, internet, maid/cook, groceries; due date and recurring shortcut 

**Behavior / acceptance —** Navigate to M16/M34 with prefilled category. Unequal rent supported through existing exact split. Track only recorded expense; no landlord payment automation. 

### **M38  Reports overview** 

**Entry / UI —** Home / group / personal; Date range, category chart, monthly total, personal or group tabs, Export 

**Behavior / acceptance —** Filter by source scope, exclude settlements from expense totals; personal data never included in a group export. Clear date boundaries and no-data state. 

### **M39  Report details** 

**Entry / UI —** Tap report category/month; Expense list, breakdown by member or category, filters 

**Behavior / acceptance —** Totals tie to underlying posted expenses for selected range. Tap source expense. Show reversed entries in history, not active total. 

### **M40  CSV export / export status** 

**Entry / UI —** Reports; Scope/date, columns preview, request, queued/ready/failed/expired, Download 

**Behavior / acceptance —** Verify access at request and download; short-lived authorized URL. Exclude out-of-scope personal data and sensitive UPI references by default. PDF/Excel and migration deferred. 

MVP v2.0, review draft        9 

INDIA-FIRST EXPENSE SHARING  /  SCREEN SPECIFICATION 

## **9. Activity, profile and settings** 

### **M41  Activity and notifications** 

**Entry / UI —** Bell from Home / push deep link; Unread/read events, group filters, mark read, linked record 

**Behavior / acceptance —** Expense edits, invites, reminders and claim confirmations; authorized detail only. Invalid/deleted target shows safe fallback. 

### **M42  Payment reminders** 

**Entry / UI —** Group balances / friend detail; Recipient, eligible amount, preview, Send 

**Behavior / acceptance —** Only authorized outstanding claims; enforce rate limits and recipient opt-out/quiet hours. No pressure language. Confirm dispatch or show retry. 

### **M43  Profile** 

**Entry / UI —** Profile tab; Name, photo, Google email, optional UPI ID, Edit, Settings 

**Behavior / acceptance —** Google identity cannot be changed by editing profile; UPI ID optional and unverified. Changes scoped to user; only share recipient details as needed. 

### **M44  Settings** 

**Entry / UI —** Profile; Notification preferences, timezone/INR, accessibility/appearance, logout **Behavior / acceptance —** Save preferences; changes persist. Sign out clears locally cached sensitive data; warn about unsent drafts. Active sessions revocable in M45. 

### **M45  Privacy / account security** 

**Entry / UI —** Settings; Sessions, revoke, request copy of personal data, delete account 

**Behavior / acceptance —** Reauthenticate for sensitive changes. Explain retention of shared ledger history; no silent deletion of obligations. Sign out/revoke invalidates session. 

### **M46  Help / disputes** 

**Entry / UI —** Profile or expense/settlement detail; Topic, affected record, reason, optional attachment, ticket status 

**Behavior / acceptance —** Only involved user can raise financial dispute. Support facilitates; cannot certify payment or alter ledger without authorized correction. 

### **M47  Sync / error recovery** 

**Entry / UI —** Pending badge or settings; Drafts, failed uploads, pending sync, retry/discard, conflict review 

**Behavior / acceptance —** Cached scopes only; local drafts clearly marked. Revalidate permission/version on reconnect; operation ID prevents duplicate. No optimistic confirmed payments. 

MVP v2.0, review draft        10 

INDIA-FIRST EXPENSE SHARING  /  SCREEN SPECIFICATION 

## **10. Admin panel (web)** 

### **A01  Admin login** 

**Entry / UI —** Admin URL; Authorized staff identity, MFA, error state 

**Behavior / acceptance —** No consumer access. Role-based route and API checks; lock/revoke compromised session. Proposed separate staff authentication with MFA. 

### **A02  Operations dashboard** 

**Entry / UI —** Admin sign-in; User/group counts, active sessions, recurring job and notification failures, ticket queue 

**Behavior / acceptance —** Aggregated operational data, date filters; no exposure of private expense text by default. 

### **A03  User list and detail** 

**Entry / UI —** Dashboard; Search by permitted identifiers, status, metadata, suspend/reinstate 

**Behavior / acceptance —** Mask sensitive fields; reason and audit mandatory. Suspension limits access, not automatic debt closure. No impersonation. 

### **A04  Group monitoring** 

**Entry / UI —** Dashboard; Authorized metadata, group status, member count, flagged cases **Behavior / acceptance —** No unrestricted expense browsing. Case-specific detail only with escalation and audit; no silent balance edits. 

### **A05  Support / disputes** 

**Entry / UI —** Dashboard; Ticket list, assignment, authorized record view, reply, resolution status 

**Behavior / acceptance —** Redact sensitive proof; log access. Support cannot force bank verification or rewrite ledger; use authorized reversal workflow. 

### **A06  Jobs and notifications** 

**Entry / UI —** Dashboard; Recurring queues, failures, retry, notification status 

**Behavior / acceptance —** Retry idempotent; prevent duplicate occurrence or financial postings. Do not broadcast sensitive amounts. 

### **A07  Staff roles and feature settings** 

**Entry / UI —** Admin settings; Roles, permissions, operational switches 

**Behavior / acceptance —** Privileged changes require MFA, reason and audit; no enablement of deferred functionality by default. 

### **A08  Audit log** 

**Entry / UI —** Admin settings; Filter actor/action/date, record ID, authorized export 

**Behavior / acceptance —** Append-only audit, access restricted. No deletion or editing from admin UI. 

MVP v2.0, review draft        11 

INDIA-FIRST EXPENSE SHARING  /  SCREEN SPECIFICATION 

## **11. Cross-screen rules and release acceptance** 

### **Common screen states** 

All asynchronous data screens support loading, empty, retry, offline and denied states where relevant. Use explicit field validation, accessible labels, readable currency, confirmation before destructive action, visible pending states and no duplicate submission. Deep links return to an authorized screen after sign-in. 

### **Core acceptance checklist** 

- Google sign-in cancel, duplicate login, session expiry, sign-out and invite continuation. 

- Group link expired/revoked; duplicate join; role escalation denied; owner transfer and member exit tested. 

- All split methods, multi-payer, excluded member, odd paise and stale membership validated; every event nets to zero. 

- Partial/full cash and UPI claim, receiver rejection, cancel/failure, duplicate confirmation, stale obligation, reversal. 

- Personal records invisible to group peers, reports exclude settlements and avoid double counting. 

- Recurring monthly short-month behavior, paused/invalid members, duplicate schedule run and review-first posting. 

- Offline draft retry and conflict resolution; private receipt URL access revoked when membership changes. 

- Admin RBAC, MFA, audited suspension, support access and inability to silently edit financial records. 

### **Open decisions before Figma / implementation** 

Approve proposed five-tab navigation; INR-only and English-first scope; invitation-only authenticated joining; owner correction and archive rules; 5 MB attachment limit; recurring review-first default; CSV export and cached offline drafts; admin MFA implementation. Test UPI hand-off on target Android/iOS apps; do not promise universal support. Review iOS sign-in requirements before release. 

### **Deferred explicitly** 

Advanced AI/OCR, business management, subscriptions and pricing, 

advertisements/partnerships, automatic bank reconciliation, wallet, deposit/prorated rent/flatmate exit specialization, savings goals, FX, advanced guest view, Splitwise import and member web. Revisit after MVP acceptance. 

MVP v2.0, review draft        12 

