#!/usr/bin/env node
/**
 * Development only: do the payment steps a test person (from dev-add-people)
 * cannot do themselves, because they cannot sign in. Goes through the real
 * settlement service, so every rule applies (only the payer records a payment,
 * only the receiver confirms, no paying more than is owed).
 *
 *   npm run dev:act-as -- pay     "Goa trip 2026" Rahul Suraj 3000 [UPI|CASH|BANK]
 *       Rahul says "I have paid" ₹3,000 to Suraj. Suraj then sees
 *       "Confirm received" in the app.
 *   npm run dev:act-as -- confirm "Goa trip 2026" Rahul
 *       Rahul confirms every pending payment sent to him.
 *   npm run dev:act-as -- reject  "Goa trip 2026" Rahul "Not received yet"
 *       Rahul says he didn't receive pending payments sent to him.
 *
 * Names match the start of a member's name (case-insensitive): "Rahul",
 * "Suraj Amrutkar" and "suraj" all work when they are unambiguous.
 */
import { NestFactory } from '@nestjs/core';
import { randomUUID } from 'node:crypto';
import { AppModule } from '../dist/app.module.js';
import { PrismaService } from '../dist/common/prisma/prisma.service.js';
import { SettlementsService } from '../dist/modules/settlements/settlements.service.js';

if (process.env.NODE_ENV === 'production') {
  console.error('dev-act-as is for local development only.');
  process.exit(2);
}
const [command, groupArg, ...rest] = process.argv.slice(2);
const usage = 'Usage: dev-act-as pay <group> <from> <to> <rupees> [UPI|CASH|BANK] | confirm <group> <receiver> | reject <group> <receiver> <reason>';
if (!['pay', 'confirm', 'reject'].includes(command) || !groupArg) {
  console.error(usage);
  process.exit(2);
}

/** "3000", "3,000", "1250.5" → paise as a string, without floating point. */
function toPaise(rupees) {
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(String(rupees).replace(/,/g, ''));
  if (!m) throw new Error(`Not an amount: ${rupees}`);
  return (BigInt(m[1]) * 100n + BigInt((m[2] ?? '').padEnd(2, '0') || '0')).toString();
}
const inr = (paise) => `₹${(Number(paise) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}`;

const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
const prisma = app.get(PrismaService);
const settlements = app.get(SettlementsService);
const act = (userId) => ({ userId, requestId: randomUUID() });

try {
  const isId = /^[0-9a-f-]{36}$/i.test(groupArg);
  const groups = await prisma.group.findMany({
    where: isId ? { scopeId: groupArg } : { name: { equals: groupArg, mode: 'insensitive' } },
    select: { scopeId: true, name: true },
  });
  if (groups.length !== 1) throw new Error(groups.length ? `Several groups are called "${groupArg}"; pass its id` : `No group "${groupArg}"`);
  const { scopeId, name } = groups[0];
  const members = await prisma.membership.findMany({
    where: { scopeId, status: 'ACTIVE' },
    select: { id: true, userId: true, user: { select: { displayName: true } } },
  });
  const member = (who) => {
    const q = who.toLowerCase();
    const hits = members.filter((m) => m.user.displayName.toLowerCase() === q);
    const found = hits.length ? hits : members.filter((m) => m.user.displayName.toLowerCase().startsWith(q));
    if (found.length !== 1) {
      throw new Error(`${found.length ? 'More than one' : 'No'} member of "${name}" matches "${who}". Members: ${members.map((m) => m.user.displayName).join(', ')}`);
    }
    return found[0];
  };

  if (command === 'pay') {
    const [fromArg, toArg, amount, method = 'UPI'] = rest;
    if (!fromArg || !toArg || !amount) throw new Error(usage);
    const from = member(fromArg);
    const to = member(toArg);
    const c = await settlements.create(
      act(from.userId),
      scopeId,
      { creditorMembershipId: to.id, amountPaise: toPaise(amount), method: method.toUpperCase(), stage: 'PENDING' },
      randomUUID(),
    );
    console.log(`${from.user.displayName} recorded ${inr(toPaise(amount))} by ${method.toUpperCase()} to ${to.user.displayName} (status ${c.status ?? 'PENDING'}).`);
    console.log(`${to.user.displayName} can now confirm or reject it.`);
  } else {
    const [receiverArg, reason] = rest;
    if (!receiverArg || (command === 'reject' && !reason)) throw new Error(usage);
    const receiver = member(receiverArg);
    const pending = await prisma.settlementClaim.findMany({
      where: { scopeId, creditorId: receiver.id, status: 'PENDING' },
      select: { id: true, revision: true, amountPaise: true, debtorId: true },
    });
    if (!pending.length) console.log(`No pending payments to ${receiver.user.displayName}.`);
    for (const c of pending) {
      const payer = members.find((m) => m.id === c.debtorId)?.user.displayName ?? 'someone';
      if (command === 'confirm') {
        await settlements.confirm(act(receiver.userId), c.id, { expectedRevision: c.revision }, randomUUID());
        console.log(`${receiver.user.displayName} confirmed ${inr(c.amountPaise)} from ${payer}.`);
      } else {
        await settlements.reject(act(receiver.userId), c.id, { expectedRevision: c.revision, reason }, randomUUID());
        console.log(`${receiver.user.displayName} rejected ${inr(c.amountPaise)} from ${payer}: "${reason}".`);
      }
    }
  }
} catch (e) {
  console.error(e?.response?.message ?? e?.response?.code ?? e.message ?? e);
  process.exitCode = 1;
} finally {
  await app.close();
}
