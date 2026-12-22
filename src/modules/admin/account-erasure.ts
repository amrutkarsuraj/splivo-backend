import { Errors } from '../../common/http/errors.js';
import { assertMemberSettled, bumpScope, lockScope, type Tx } from '../../common/scope/scope.helpers.js';

/** Shown in shared history after erasure (DB design §59: minimal identity, never hard-delete). */
export const ERASED_NAME = 'Former member';

export interface ErasureResult {
  /** Object-storage keys to delete once the transaction has committed. */
  objectKeys: string[];
  /** The Firebase UID to delete from Firebase Auth once committed. */
  firebaseUid: string;
}

/**
 * BR-38: carries out an approved deletion request inside the caller's
 * transaction. Refuses while the person still owes, is owed, has a pending
 * claim or an open dispute, or owns a group: debts are never waived and a group
 * is never left without an owner. Then:
 *
 * - shared history stays (ledger rows are immutable anyway) but the person is
 *   shown as "Former member": name, email, UPI ID, photo and sign-in identity
 *   are removed and the account can no longer sign in;
 * - private data is deleted: personal records with their receipts, personal
 *   schedules, notifications, exports, preferences' quiet hours, push tokens;
 * - memberships end as LEFT, group schedules they created end.
 *
 * Support tickets are kept (retention per the approved privacy policy).
 */
export async function eraseUser(tx: Tx, userId: string): Promise<ErasureResult> {
  const [user] = await tx.$queryRaw<{ firebase_uid: string; status: string }[]>`
    SELECT firebase_uid, status FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
  if (!user) throw Errors.notFound('USER_NOT_FOUND');
  if (user.status === 'ANONYMIZED') throw Errors.rule('ALREADY_ERASED', 'This account was already erased');

  // Lock every scope the person is active in, in a fixed order, then check each.
  const memberships = await tx.membership.findMany({
    where: { userId, status: 'ACTIVE' },
    select: { id: true, scopeId: true, role: true, scope: { select: { kind: true, status: true } } },
    orderBy: { scopeId: 'asc' },
  });
  for (const m of memberships) {
    await lockScope(tx, m.scopeId);
    if (m.role === 'OWNER' && m.scope.kind === 'GROUP' && m.scope.status !== 'ARCHIVED') {
      throw Errors.rule('OWNER_MUST_TRANSFER', 'This person owns a group: ownership must be transferred first', {
        scopeId: m.scopeId,
      });
    }
    await assertMemberSettled(tx, m.scopeId, m.id, userId);
  }
  const disputes = await tx.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM disputes d
    LEFT JOIN settlement_claims c ON c.id = d.claim_id
    LEFT JOIN memberships md ON md.id = c.debtor_id
    LEFT JOIN memberships mc ON mc.id = c.creditor_id
    WHERE d.status = 'OPEN' AND (d.raised_by_id = ${userId}::uuid OR md.user_id = ${userId}::uuid OR mc.user_id = ${userId}::uuid)`;
  if ((disputes[0]?.n ?? 0) > 0) throw Errors.rule('MEMBER_HAS_OPEN_DISPUTES', 'Resolve open disputes first');

  const now = new Date();

  // End memberships (an owner of an archived group stays its owner, anonymised).
  for (const m of memberships) {
    if (m.role === 'OWNER') continue;
    await tx.membership.update({ where: { id: m.id }, data: { status: 'LEFT', endedAt: now } });
    await bumpScope(tx, m.scopeId, { type: 'MEMBER_LEFT', membershipId: m.id });
  }

  // Files: personal receipts, avatar, exports. Shared receipts and payment
  // proofs belong to the group's history and stay.
  const files = await tx.attachment.findMany({
    where: {
      ownerId: userId,
      status: { not: 'DELETED' },
      OR: [{ personalEntryId: { not: null } }, { purpose: { in: ['AVATAR', 'EXPORT'] } }, { status: { in: ['STAGED', 'QUARANTINED'] } }],
    },
    select: { id: true, objectKey: true },
  });
  if (files.length) {
    await tx.attachment.updateMany({ where: { id: { in: files.map((f) => f.id) } }, data: { status: 'DELETED' } });
  }
  await tx.exportJob.updateMany({ where: { ownerId: userId, status: { not: 'EXPIRED' } }, data: { status: 'EXPIRED' } });

  // Private records and personal schedules (occurrences first: they reference both).
  await tx.$executeRaw`
    DELETE FROM occurrences WHERE schedule_id IN (SELECT id FROM schedules WHERE owner_id = ${userId}::uuid AND scope_id IS NULL)
       OR personal_entry_id IN (SELECT id FROM personal_entries WHERE owner_id = ${userId}::uuid)`;
  await tx.$executeRaw`DELETE FROM schedules WHERE owner_id = ${userId}::uuid AND scope_id IS NULL`;
  await tx.$executeRaw`DELETE FROM personal_entries WHERE owner_id = ${userId}::uuid`;
  await tx.schedule.updateMany({ where: { ownerId: userId, status: { not: 'ENDED' } }, data: { status: 'ENDED', nextDate: null } });

  // Inbox and devices.
  await tx.$executeRaw`
    DELETE FROM push_deliveries WHERE notification_id IN (SELECT id FROM notifications WHERE user_id = ${userId}::uuid)`;
  await tx.notification.deleteMany({ where: { userId } });
  await tx.$executeRaw`
    DELETE FROM push_deliveries WHERE device_token_id IN (SELECT id FROM device_tokens WHERE user_id = ${userId}::uuid)`;
  await tx.deviceToken.deleteMany({ where: { userId } });
  await tx.session.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: now } });
  await tx.preference.updateMany({ where: { userId }, data: { quietStart: null, quietEnd: null, updatedAt: now } });

  // Identity: a later Google sign-in with the same account starts a new, empty account.
  await tx.identity.deleteMany({ where: { userId } });
  await tx.user.update({
    where: { id: userId },
    data: {
      displayName: ERASED_NAME,
      email: null,
      upiId: null,
      avatarAttachmentId: null,
      status: 'ANONYMIZED',
      firebaseUid: `erased:${userId}`,
      updatedAt: now,
    },
  });

  return { objectKeys: files.map((f) => f.objectKey), firebaseUid: user.firebase_uid };
}
