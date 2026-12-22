#!/usr/bin/env node
/**
 * Development only: adds test people to a group so you can try splitting
 * without more phones or Google accounts. They join through the real invite
 * code (the same path as tapping an invite link), so balances, sync and audit
 * stay consistent. They cannot sign in; they exist so you can split with them.
 *
 *   npm run build
 *   DATABASE_URL=... node --env-file=.env scripts/dev-add-people.mjs "Goa trip 2026" "Rahul Sharma" "Priya Patel"
 *
 * With no names, four default test people are added. Running it again reuses
 * people who already exist and skips anyone already in the group.
 */
import { NestFactory } from '@nestjs/core';
import { randomUUID } from 'node:crypto';
import { AppModule } from '../dist/app.module.js';
import { PrismaService } from '../dist/common/prisma/prisma.service.js';
import { InvitesService } from '../dist/modules/invites/invites.service.js';

if (process.env.NODE_ENV === 'production') {
  console.error('dev-add-people is for local development only.');
  process.exit(2);
}
const [groupArg, ...names] = process.argv.slice(2);
if (!groupArg) {
  console.error('Usage: node scripts/dev-add-people.mjs "<group name or id>" ["Full Name" …]');
  process.exit(2);
}
const people = names.length ? names : ['Rahul Sharma', 'Priya Patel', 'Amit Kulkarni', 'Sneha Joshi'];

const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
const prisma = app.get(PrismaService);
const invites = app.get(InvitesService);

try {
  const isId = /^[0-9a-f-]{36}$/i.test(groupArg);
  const groups = await prisma.group.findMany({
    where: isId ? { scopeId: groupArg } : { name: { equals: groupArg, mode: 'insensitive' } },
    select: { scopeId: true, name: true },
  });
  if (groups.length !== 1) throw new Error(groups.length ? `Several groups are called "${groupArg}"; pass its id` : `No group "${groupArg}"`);
  const { scopeId, name } = groups[0];
  const owner = await prisma.membership.findFirst({ where: { scopeId, role: { in: ['OWNER', 'ADMIN'] }, status: 'ACTIVE' } });
  if (!owner) throw new Error('The group has no active owner or admin');

  const project = process.env.FIREBASE_PROJECT_ID ?? 'dev';
  const invite = await invites.createGroupInvite({ userId: owner.userId, requestId: randomUUID() }, scopeId, 1);
  for (const displayName of people) {
    const uid = `dev:${displayName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
    // Someone made into a sign-in account by dev:test-login has a real Firebase
    // UID now; find them by their test email so they are not created twice.
    const testEmail = `${uid.slice(4).replace(/-/g, '.')}@splivo.test`;
    const linked = await prisma.user.findFirst({ where: { firebaseProject: project, email: testEmail } });
    const user =
      linked ??
      (await prisma.user.upsert({
      where: { firebaseProject_firebaseUid: { firebaseProject: project, firebaseUid: uid } },
      create: {
        firebaseProject: project,
        firebaseUid: uid,
        displayName,
        upiId: `${uid.slice(4).replace(/-/g, '.')}@okdev`,
        preferences: { create: {} },
        syncState: { create: {} },
      },
      update: {},
      }));
    const already = await prisma.membership.findFirst({ where: { scopeId, userId: user.id, status: 'ACTIVE' } });
    if (already) {
      console.log(`- ${displayName}: already in "${name}"`);
      continue;
    }
    await invites.accept({ userId: user.id, requestId: randomUUID() }, invite.token);
    console.log(`+ ${displayName} joined "${name}"`);
  }
  // The link was only for this script: don't leave it usable.
  await invites.revoke({ userId: owner.userId, requestId: randomUUID() }, invite.inviteId ?? invite.id);
} finally {
  await app.close();
}
