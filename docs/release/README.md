# Splivo release guide (step 8)

How to take Splivo from this folder to a beta and then the stores. Steps marked **(you)** need your accounts, keys or decisions; everything else is already in the repo.

Order: [1. Accounts](#1-accounts-you) → [2. Server](#2-server) → [3. Staff](#3-first-staff-account) → [4. Android](#4-android-build) → [5. iOS](#5-ios-build) → [6. Beta](#6-beta) → [7. Store listing](#7-store-listing) → [8. Launch checks](#8-launch-day-checklist).

---

## 1. Accounts (you)

| What | Why | Notes |
|---|---|---|
| Domain + DNS | API, staff console, invite links | Three names: `api.<domain>`, `admin.<domain>`, `<domain>` (invites `https://<domain>/i/<token>`). The app defaults to `splivo.app`; build with `-Psplivo.inviteHost=<domain>` if yours differs. |
| VPS (2 vCPU / 4 GB is enough for beta) | Runs everything in `deploy/` | Ubuntu LTS + Docker Engine with the compose plugin. Open ports 80 and 443 only. |
| Firebase **production** project | Google sign-in, FCM push | Keep it separate from dev. Enable Google sign-in. Create a service account key (Project settings → Service accounts). |
| Cloudflare R2 | Receipts, CSV exports | One **private** bucket; an API token limited to that bucket (Object Read & Write). |
| Google Play Console | Android release | One-time fee. New personal accounts must run a closed test with at least 12 testers for 14 days before production access. |
| Apple Developer Program | iOS release | Yearly fee. You need the Team ID for Universal Links. |
| Legal review | Privacy policy, terms | Draft in [privacy-policy-draft.md](privacy-policy-draft.md). Have it reviewed before publishing (DPDP Act 2023). |

## 2. Server

On the VPS, clone the backend and admin repos side by side in `/opt/splivo`, then:

```sh
cd /opt/splivo
git clone https://github.com/amrutkarsuraj/splivo-backend.git
git clone https://github.com/amrutkarsuraj/splivo-admin-panel.git
cd splivo-backend/deploy
cp .env.example .env && chmod 600 .env
# Fill every value. Generate keys:
openssl rand -base64 24   # POSTGRES_PASSWORD
openssl rand -base64 32   # PUSH_TOKEN_KEY
openssl rand -base64 32   # STAFF_TOTP_KEY (a different value)
```

- Keep `PUSH_TOKEN_KEY` and `STAFF_TOTP_KEY` in a password manager too. **Losing them is permanent:** device tokens and every staff authenticator would have to be re-registered.
- `ADMIN_ALLOWED_IPS`: your office/home/VPN addresses. The console answers 404 to everyone else.

Firebase key:

```sh
cp ~/firebase-service-account.json secrets/
sudo chown 10001:10001 secrets/firebase-service-account.json
sudo chmod 400 secrets/firebase-service-account.json
```

Point DNS (A/AAAA) for all three names at the server, then start:

```sh
docker compose -f docker-compose.yml --env-file .env up -d --build
docker compose -f docker-compose.yml --env-file .env ps          # migrate: exited (0); others: running/healthy
curl -fsS https://api.<domain>/health/ready
```

`migrate` runs `prisma migrate deploy` and the idempotent seed on every start, then exits. **Never** run `prisma db push` against production: migration `0002_constraints` holds hand-written checks and triggers that `db push` would drop.

**Updating** later: pull the new code, then the same `up -d --build`. Migrations run before the API and worker start.

**Backups:** add the nightly job and copy the dumps off the server (a second R2 bucket is fine):

```sh
crontab -e
15 2 * * * /opt/splivo/splivo-backend/deploy/backup.sh >> /var/log/splivo-backup.log 2>&1
```

Restore test (do it once before beta):
`docker compose ... exec -T db pg_restore -U splivo -d splivo_restore_test --create < /var/backups/splivo/<file>.dump`.

## 3. First staff account

```sh
docker compose -f docker-compose.yml --env-file .env run --rm api \
  node dist/cli/staff-create.js --email you@yourcompany.com --role PLATFORM_ADMIN
```

It prints a one-time temporary password. Open `https://admin.<domain>`, sign in, set a new password (12+ characters), scan the QR code with an authenticator app, and **save the 8 recovery codes** offline. Create other staff from **Roles & flags → Staff** in the console. Give support people `SUPPORT` only.

Roles: `SUPPORT` (tickets, disputes, case view with a reason), `OPERATIONS` (jobs, flags, freezing scopes), `PLATFORM_ADMIN` (staff and roles, everything else). Staff can never edit balances or confirm a payment for someone.

**Deletion requests** (Users → Data & deletion requests): *Start review*, then *Erase account now*. Erasure is immediate and permanent. It is refused while the person owes or is owed money, has a pending payment or an open dispute, or owns a group (ask them to settle or transfer ownership through Help). It also deletes their Firebase sign-in account; if a file or the Firebase account could not be deleted, the console says so. Remove it by hand from R2 or the Firebase console.

**Emergency switches** (Roles & flags → Operational switches): `pause_push`, `pause_exports`, `pause_reminders`, `pause_recurring`. Each needs a reason and is audited.

## 4. Android build

### 4.1 Signing key (you, once)

```sh
keytool -genkeypair -v -keystore ~/splivo-upload.jks -keyalg RSA -keysize 4096 \
  -validity 10000 -alias upload
```

Back up the `.jks` file and its password; Play App Signing lets you reset a lost upload key, but only through support. Then create `splivo_mobile/android/key.properties` (git-ignored):

```properties
storeFile=/Users/<you>/splivo-upload.jks
storePassword=...
keyAlias=upload
keyPassword=...
```

Without this file, release builds are signed with the debug key. That is fine for local testing, but Play rejects it.

### 4.2 Firebase config

```sh
cd splivo_mobile
dart pub global activate flutterfire_cli
flutterfire configure --project=<prod-project-id>   # Android com.splivo.app, iOS com.splivo.app
```

In the Firebase console, add the **SHA-1 and SHA-256** of both your upload key and the Play App Signing key (Play Console → App integrity), or Google sign-in fails in store builds.

### 4.3 Version and build

Bump `version:` in `pubspec.yaml` for every upload (`1.0.0+1` → `1.0.1+2`; the number after `+` must always go up).

```sh
flutter build appbundle --release \
  --dart-define=API_BASE_URL=https://api.<domain>/v1 \
  --dart-define=GOOGLE_SERVER_CLIENT_ID=<web client id>.apps.googleusercontent.com \
  -Psplivo.inviteHost=<domain> \
  --obfuscate --split-debug-info=build/symbols
```

Upload `build/app/outputs/bundle/release/app-release.aab`. Keep `build/symbols` for each version to read crash stack traces.

### 4.4 Invite links (App Links)

Edit `deploy/well-known/assetlinks.json`: replace the placeholders with the SHA-256 of the **Play App Signing** key and your **upload** key (`keytool -list -v -keystore ~/splivo-upload.jks`). Check after deploy:
`https://<domain>/.well-known/assetlinks.json`, then on a phone, `adb shell pm get-app-links com.splivo.app` should show `verified`.

### 4.5 Icon

The app still uses the Flutter default icon. Add a 1024×1024 PNG (no transparency for iOS) and generate all sizes, e.g. with the `flutter_launcher_icons` dev dependency, or in Android Studio (Image Asset) and Xcode (AppIcon).

## 5. iOS build

The app builds unsigned on this Mac (`flutter build ios --release --no-codesign`). The minimum iOS version is 15.0, because Firebase Auth requires it. Signing and uploading need your Apple account.

1. Open `splivo_mobile/ios/Runner.xcworkspace`. The bundle ID is `com.splivo.app`. Set your Team under Signing & Capabilities.
2. Capabilities: **Push Notifications**, **Background Modes → Remote notifications**, **Associated Domains** with `applinks:<domain>`.
3. Upload an APNs key to Firebase (Project settings → Cloud Messaging).
4. Replace `REPLACE_TEAM_ID` in `deploy/well-known/apple-app-site-association`.
5. **Sign in with Apple** (guideline 4.8) is built in: on iOS the sign-in screen shows *Continue with Apple* above Google, and `Runner.entitlements` has the capability. To switch it on (you):
   - Apple Developer → Identifiers → `com.splivo.app` → enable **Sign in with Apple** (Xcode's automatic signing does this too).
   - Firebase console → Authentication → Sign-in method → enable **Apple**. Under *OAuth code flow configuration* enter your Team ID, a **Key ID** and its **private key** (Apple Developer → Keys → new key with Sign in with Apple). Firebase needs these to revoke Splivo's Apple access when someone requests account deletion, which Apple requires.
   - Apple may share only a private relay email (`…@privaterelay.appleid.com`) and shares the name only on first sign-in. If no name arrives, the app asks for one.
   - Android shows Google only. Apple on Android would need an Apple Services ID and the web flow.
6. `flutter build ipa --release --dart-define=...` (same defines as Android), then upload with Xcode Organizer or Transporter.

## 6. Beta

| Phase | Who | Length | Exit criteria |
|---|---|---|---|
| Internal | You + 2–5 people, Play **Internal testing** / TestFlight internal | 1 week | Every flow below done on real phones, with real UPI apps |
| Closed | 12–30 friends and flatmates in 3+ real groups, Play **Closed testing** / TestFlight external | 2–3 weeks (Play needs 14 days with 12+ testers) | No open money bugs; balance mismatch count on the dashboard stays 0; nightly backups restored once |

**Flows to try by hand** (the automated journey in `splivo-backend/test/release.db-spec.ts` covers the same path against the API):

1. Sign in → create group → share the invite on WhatsApp → second phone taps it and joins.
2. Add expenses with every split method and two payers; edit one with a reason; reverse one.
3. Settle up by UPI (Google Pay / PhonePe / Paytm), receiver confirms; reject one with a reason; undo one with both approvals.
4. Airplane mode: add an expense, turn the network on, and check it posts once.
5. Receipts: upload and view; try a PDF and check it is refused.
6. Push: reminder, claim, confirm; quiet hours.
7. Personal records, a monthly recurring schedule (draft → review → post), reports, CSV export.
8. Help → report a problem on an expense → staff replies in the console → push arrives. Open a dispute and resolve it in the console.
9. Privacy → sign out another device; request account deletion (it asks you to sign in again).

Watch daily during beta: console **Dashboard** (balance mismatches must be 0, failed jobs), **Jobs** (retry failed), **Support**.

## 7. Store listing

- **Name:** Splivo. **Category:** Finance. **Short description:** for example "Split bills with friends and flatmates. Settle up by UPI."
- Screenshots: phone 1080×1920 or larger (Play at least 2, App Store 6.7" and 6.5"); feature graphic 1024×500 (Play).
- Privacy policy URL: host the reviewed policy, for example at `https://<domain>/privacy` (add a `handle /privacy` to the Caddyfile or host it elsewhere).
- Support email shown in the listing.
- **Play Data safety / App Store privacy labels**: see the table in [privacy-policy-draft.md](privacy-policy-draft.md#data-safety-answers).
- **Account deletion URL** (required by Play): the in-app path is Profile → Privacy → Delete account; Play also wants a web page that explains how to ask. A page at `https://<domain>/delete-account` with the in-app steps and the support email is enough.
- Financial features declaration (Play): Splivo **does not** move money, hold funds or give credit. UPI opens the user's own UPI app. Say exactly that.
- Content rating questionnaire: no user-generated public content; no gambling.

## 8. Launch-day checklist

- [ ] `.env` filled; keys copied to the password manager; firebase key chown 10001 / chmod 400
- [ ] `https://api.<domain>/health/ready` returns 200; staff console opens only from allowed IPs
- [ ] Staff MFA enrolled; recovery codes stored offline; a second PLATFORM_ADMIN exists
- [ ] Backup cron running, copied off the server, one restore tested
- [ ] `assetlinks.json` and `apple-app-site-association` have real values; invite link opens the app
- [ ] Release built with the production `API_BASE_URL` and the upload key, not debug
- [ ] Privacy policy reviewed and published; deletion page live
- [ ] Apple sign-in enabled in Firebase (with the revocation key) and tested on a real iPhone
- [ ] Dashboard: 0 balance mismatches, 0 failed jobs after a day of beta use

## What has been checked, and what has not

**Automated, passing on this machine:**
- Backend: 47 unit, 5 e2e and 95 database tests, including the full journey and an access sweep over about 43 routes as an outsider and a member.
- Mobile: 52 widget/unit tests.
- Admin: type check, lint and production build.
- Mobile release APK builds with the App Link host in the manifest; the iOS app builds unsigned.

**Not checked yet:** Docker images and compose (Docker is not installed here); a real PostgreSQL 16 server and concurrent load; real R2, FCM and APNs; a signed iOS build on a device; Google and Apple sign-in and re-authentication against a real Firebase project; the login forms clicked in a browser (the server side was exercised over HTTP).
