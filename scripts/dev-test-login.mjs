#!/usr/bin/env node
/**
 * Development only: lets you sign in AS one of the test people (added with
 * dev:add-people), e.g. on the simulator, while you are yourself on the phone.
 *
 * For each person it creates a Firebase email/password account in the dev
 * project and links that person's Splivo account to it, so after signing in
 * you see their groups, balances and payments. Sign-in still goes through
 * Firebase and the normal API checks: there is no backdoor in the API.
 *
 * Needs Email/Password turned on in the Firebase console
 * (Authentication → Sign-in method) for the dev project.
 *
 *   DATABASE_URL=... npm run dev:test-login                    # the four default people
 *   DATABASE_URL=... npm run dev:test-login -- "Priya Patel"   # just one
 *   … -- --password "something"                                 # default: splivo123
 *
 * Email is <first>.<last>@splivo.test (priya.patel@splivo.test).
 * Running it again is safe: people already linked are left as they are.
 */
import { readFileSync } from 'node:fs';
import { PrismaClient } from '@prisma/client';

if (process.env.NODE_ENV === 'production') {
  console.error('dev-test-login is for local development only.');
  process.exit(2);
}

const args = process.argv.slice(2);
let password = 'splivo123';
const names = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--password') password = args[++i];
  else names.push(args[i]);
}
if (!password || password.length < 6) {
  console.error('The password needs at least 6 characters.');
  process.exit(2);
}
const people = names.length ? names : ['Rahul Sharma', 'Priya Patel', 'Amit Kulkarni', 'Sneha Joshi'];

const project = process.env.FIREBASE_PROJECT_ID;
if (!project) {
  console.error('FIREBASE_PROJECT_ID is not set (it is in .env).');
  process.exit(2);
}

// The Android app's public API key for the same project.
function apiKey() {
  if (process.env.FIREBASE_WEB_API_KEY) return process.env.FIREBASE_WEB_API_KEY;
  const file = new URL('../../splivo_mobile/android/app/google-services.json', import.meta.url);
  const json = JSON.parse(readFileSync(file, 'utf8'));
  if (json.project_info?.project_id !== project) {
    throw new Error(`google-services.json is for ${json.project_info?.project_id}, not ${project}`);
  }
  return json.client[0].api_key[0].current_key;
}
const key = apiKey();

async function identityToolkit(method, body) {
  const res = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:${method}?key=${key}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, returnSecureToken: true }),
  });
  const json = await res.json();
  if (!res.ok) {
    const code = json.error?.message ?? `HTTP ${res.status}`;
    const err = new Error(code);
    err.code = code;
    throw err;
  }
  return json;
}

/** Firebase UID for the email, creating the account the first time. */
async function firebaseUid(email) {
  try {
    return (await identityToolkit('signUp', { email, password })).localId;
  } catch (e) {
    if (e.code !== 'EMAIL_EXISTS') throw e;
    return (await identityToolkit('signInWithPassword', { email, password })).localId;
  }
}

const slug = (name) => name.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const prisma = new PrismaClient();
const done = [];

try {
  for (const name of people) {
    const s = slug(name);
    const email = `${s.replace(/-/g, '.')}@splivo.test`;
    const user =
      (await prisma.user.findUnique({
        where: { firebaseProject_firebaseUid: { firebaseProject: project, firebaseUid: `dev:${s}` } },
      })) ?? (await prisma.user.findFirst({ where: { firebaseProject: project, email } }));
    if (!user) {
      console.warn(`Skipping "${name}": no test person with that name. Add them first with dev:add-people.`);
      continue;
    }
    const uid = await firebaseUid(email);
    if (user.firebaseUid !== uid) {
      await prisma.user.update({ where: { id: user.id }, data: { firebaseUid: uid, email } });
    }
    done.push({ name: user.displayName, email });
  }
} catch (e) {
  if (e.code === 'PASSWORD_LOGIN_DISABLED' || e.code === 'OPERATION_NOT_ALLOWED') {
    console.error(
      'Email/Password sign-in is off for this Firebase project.\n' +
        `Turn it on: https://console.firebase.google.com/project/${project}/authentication/providers ` +
        '→ Email/Password → Enable → Save. Then run this again.',
    );
  } else if (e.code === 'INVALID_LOGIN_CREDENTIALS' || e.code === 'INVALID_PASSWORD') {
    console.error('That account already exists with a different password. Pass the original one with --password.');
  } else {
    console.error(e.message);
  }
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}

if (done.length) {
  console.log('\nTest sign-ins (use "Test account sign-in" on the app\'s sign-in screen):\n');
  for (const d of done) console.log(`  ${d.name.padEnd(16)} ${d.email.padEnd(28)} password: ${password}`);
  console.log('');
}
