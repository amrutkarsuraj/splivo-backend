# Splivo privacy policy (DRAFT)

> **Draft for legal review. Do not publish as is.** It describes what the code in this repository actually does as of December 2026. A lawyer must check it against the Digital Personal Data Protection Act 2023 and its Rules, and the open decisions marked **[DECIDE]** must be filled in. Replace `<Company>`, `<domain>` and `<support email>`.

**Last updated:** [DECIDE]

<Company> ("we") runs Splivo, an app for recording and splitting shared expenses and settling up between friends, flatmates and groups. This policy explains what personal data Splivo collects, why it collects it, and the choices you have.

## What Splivo does not do

- Splivo **does not move money**. It does not hold funds, process payments, give credit or connect to your bank. When you pay by UPI, Splivo opens your own UPI app. The payment happens there, between you and your bank.
- Splivo does not sell personal data or show advertising.
- Splivo uses no third-party analytics or advertising SDKs.

## Data we collect

| Data | Source | Purpose |
|---|---|---|
| Name, email address and profile photo from your Google account, or the name and email (possibly a private relay address) you choose to share with Sign in with Apple; a Firebase user ID | You, when you sign in | Your account; showing you to people in your groups |
| Display name, UPI ID (optional), language and preferences | You | Your profile; filling in payment requests to you |
| Groups, friends, expenses, splits, payment claims and confirmations, comments, reasons for edits | You and other members of your groups | The core service: balances and history that everyone in the group can trust |
| Receipt images (JPEG/PNG, up to 5 MB each) | You | Attached to an expense; visible to members of that group |
| Personal records (your own income and spending) | You | Visible **only to you**; never shown to groups or to support staff by default |
| Device information: device ID, platform, app version, push token (stored encrypted), sign-in times | Your device | Keeping you signed in, letting you sign out other devices, sending notifications |
| Support tickets, dispute details and messages | You | Answering your questions and resolving disputes |
| Server logs (IP address, request time, errors) | Automatically | Security and troubleshooting. Kept for [DECIDE, e.g. 30 days] |

We do not collect your contacts, location, SMS, bank account numbers, UPI PINs or card details.

## Who can see your data

- **Members of a group** see that group's expenses, splits, payments and receipts, plus your name and photo. Someone who leaves a group still appears by name in its history, because the history must stay correct for everyone else.
- **A friend** in a direct (non-group) ledger sees what you share with them.
- **Splivo support staff** see only what they need for a support case or dispute, and every view is recorded in an audit log. Viewing a group's details needs a written reason. Staff cannot change balances or confirm a payment for anyone. Personal records are not shown to staff by default.
- **Service providers** that process data for us: Google Firebase (sign-in, push notifications), Apple (if you use Sign in with Apple), Cloudflare R2 (receipt and export file storage), and our server host [DECIDE: provider and region]. [DECIDE: confirm the data locations, and cross-border transfer terms if any are outside India.]
- **Authorities**, when Indian law requires it.

## Notifications

You can turn off each type of notification and set quiet hours in Settings. Lock-screen notifications do not show amounts.

## Keeping and deleting data

- You can delete your **personal records** at any time.
- **Deleting your account:** Profile → Privacy → Delete account. You will be asked to sign in again. If you still owe or are owed money, or have open payment claims or disputes, the app tells you first. We do not waive debts silently.
- If you signed in with Apple, Splivo revokes its access to your Apple ID when you request deletion. You can also remove it yourself in your Apple ID settings.
- When we complete a deletion request, we remove your profile, photo, UPI ID, devices, push tokens and personal records. Expenses and payments you shared with others are kept so their balances stay correct, but your name in them is replaced with a minimal label such as "Former member". [DECIDE: the exact time to complete a request (e.g. 30 days) and how long shared history and support records are kept.]
- CSV exports you request are private to you and deleted after 24 hours.
- Receipt uploads that are never attached to an expense are deleted automatically.
- Backups are kept for 14 days and then overwritten.

## Your rights

Under the DPDP Act you can ask to access, correct or erase your personal data, raise a grievance, and nominate someone to act for you. Use **Help → Contact support** in the app or write to <support email>. Grievance officer: [DECIDE: name, contact]. If we do not resolve your grievance, you can complain to the Data Protection Board of India.

## Security

Data is encrypted in transit (TLS). Push tokens and staff authentication secrets are encrypted at rest. Receipts are stored privately and shown only through links that expire after 5 minutes. Staff accounts need a password and a second factor, and every privileged staff action is logged.

## Children

Splivo is not meant for children under 18. [DECIDE: confirm the age, and the verifiable parental consent requirement under the DPDP Act if you allow younger users.]

## Changes

We will notify you in the app before a material change to this policy takes effect.

## Contact

<Company>, [DECIDE: address]. <support email>

---

## Data safety answers

Internal notes for filling in the Google Play **Data safety** form and Apple **App Privacy** labels. Not part of the published policy. Re-check these if you add an SDK.

| Data type (store wording) | Collected | Shared with third parties | Purpose | Optional |
|---|---|---|---|---|
| Name | Yes | No | App functionality, Account management | No |
| Email address | Yes | No | Account management | No |
| User IDs | Yes | No | Account management | No |
| Photos (receipts, profile) | Yes | No | App functionality | Yes |
| Other financial info (expenses, UPI ID) | Yes | No | App functionality | UPI ID optional |
| Purchase history | No | | | |
| Messages (support tickets) | Yes | No | Customer support | Yes |
| Device or other IDs (device ID, push token) | Yes | No | App functionality | No |
| Crash logs / diagnostics | No (no crash SDK yet) | | | |
| Location, contacts, SMS, web history | No | | | |

- Processing by Firebase and Cloudflare on our behalf counts as "service provider" use, not "sharing", on both stores.
- Encrypted in transit: **Yes**. Users can request deletion: **Yes** (in app + web page).
- Apple: none of the data is used for tracking. Everything above is "Linked to you".
