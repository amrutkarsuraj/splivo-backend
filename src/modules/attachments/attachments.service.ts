import { Inject, Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { audit } from '../../common/audit/audit.js';
import { Errors } from '../../common/http/errors.js';
import type { Actor } from '../../common/http/request-context.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { bumpScope, lockScope, pushUserChange, requireActiveScope, requireMember } from '../../common/scope/scope.helpers.js';
import { OBJECT_STORAGE, sniffImage, type ObjectStorage } from '../../common/storage/object-storage.js';
import type { CreateAttachmentDto } from './attachments.dto.js';

const UPLOAD_WINDOW_SEC = 15 * 60;
const READ_URL_SEC = 5 * 60;
const MAX_STAGED_PER_USER = 20;
const MAX_RECEIPTS_PER_EXPENSE = 5;

/**
 * TDD §8 private receipt lifecycle: stage → signed PUT → finalize (size and
 * file-signature check) → link to a record → short-lived signed reads.
 * Receipts are optional: an expense never waits for, or fails because of, one.
 */
@Injectable()
export class AttachmentsService {
  private readonly logger = new Logger(AttachmentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(OBJECT_STORAGE) private readonly storage: ObjectStorage,
  ) {}

  async stage(actor: Actor, dto: CreateAttachmentDto) {
    if (dto.scopeId) {
      const scope = await this.prisma.scope.findUnique({ where: { id: dto.scopeId } });
      if (!scope) throw Errors.notFound('SCOPE_NOT_FOUND');
      await requireMember(this.prisma, dto.scopeId, actor.userId);
      if (scope.status !== 'ACTIVE') throw Errors.rule('SCOPE_ARCHIVED', 'This group is read-only');
    }
    const staged = await this.prisma.attachment.count({
      where: { ownerId: actor.userId, status: 'STAGED', expiresAt: { gt: new Date() } },
    });
    if (staged >= MAX_STAGED_PER_USER) throw Errors.tooMany('TOO_MANY_UPLOADS', 'Finish your other uploads first');

    // Random key only: no names, UPI IDs or amounts (TDD §8).
    const objectKey = `r/${randomUUID()}`;
    const expiresAt = new Date(Date.now() + UPLOAD_WINDOW_SEC * 1000);
    const a = await this.prisma.attachment.create({
      data: {
        ownerId: actor.userId, scopeId: dto.scopeId ?? null, purpose: dto.purpose, objectKey,
        mimeType: dto.mimeType, byteSize: BigInt(dto.byteSize), status: 'STAGED', expiresAt,
      },
    });
    const upload = await this.storage.signPut(objectKey, dto.mimeType, dto.byteSize, UPLOAD_WINDOW_SEC);
    return { attachmentId: a.id, status: a.status, upload, expiresAt };
  }

  /** Re-authorise, then check the stored object really is the declared image. Idempotent. */
  async finalize(actor: Actor, attachmentId: string) {
    const a = await this.prisma.attachment.findUnique({ where: { id: attachmentId } });
    if (!a || a.ownerId !== actor.userId) throw Errors.notFound('ATTACHMENT_NOT_FOUND');
    if (a.status === 'VERIFIED') return this.view(a, actor.userId);
    if (a.status !== 'STAGED') throw Errors.rule('ATTACHMENT_NOT_STAGED', 'This upload can no longer be used');
    if (a.expiresAt && a.expiresAt < new Date()) throw Errors.gone('UPLOAD_EXPIRED', 'The upload window expired. Try again.');

    const head = await this.storage.head(a.objectKey);
    if (!head) throw Errors.rule('UPLOAD_MISSING', 'The file has not arrived yet');
    const kind = head.size > 0 ? sniffImage(await this.storage.readPrefix(a.objectKey, 16)) : null;
    if (head.size !== Number(a.byteSize) || kind !== a.mimeType) {
      // Quarantine and remove: never associate unverified content with a record.
      await this.prisma.attachment.update({ where: { id: a.id }, data: { status: 'QUARANTINED' } });
      await this.storage.delete(a.objectKey).catch((e: unknown) => this.logger.warn(`Delete failed for ${a.id}: ${String(e)}`));
      throw Errors.rule('ATTACHMENT_INVALID', 'Only JPEG or PNG images of the declared size are accepted');
    }
    const done = await this.prisma.attachment.update({ where: { id: a.id }, data: { status: 'VERIFIED', expiresAt: null } });
    return this.view(done, actor.userId);
  }

  /** Attach a verified receipt to the expense's current version. */
  linkToExpense(actor: Actor, expenseId: string, attachmentId: string) {
    return this.prisma.$transaction(async (tx) => {
      const expense = await tx.expense.findUnique({ where: { id: expenseId } });
      if (!expense) throw Errors.notFound('EXPENSE_NOT_FOUND');
      const scope = await lockScope(tx, expense.scopeId);
      await requireMember(tx, scope.id, actor.userId).catch(() => {
        throw Errors.notFound('EXPENSE_NOT_FOUND');
      });
      requireActiveScope(scope);
      const a = await tx.attachment.findUnique({ where: { id: attachmentId } });
      if (!a || a.ownerId !== actor.userId) throw Errors.notFound('ATTACHMENT_NOT_FOUND');
      const current = await tx.expenseVersion.findFirstOrThrow({ where: { expenseId }, orderBy: { versionNo: 'desc' } });
      if (a.expenseVersionId) {
        const linked = await tx.expenseVersion.findUnique({ where: { id: a.expenseVersionId } });
        if (linked?.expenseId === expenseId) return this.listFor(tx, expenseId, actor.userId); // repeat: no-op
        throw Errors.rule('ATTACHMENT_IN_USE', 'This receipt is already attached elsewhere');
      }
      if (a.status !== 'VERIFIED' || a.purpose !== 'RECEIPT' || a.scopeId !== scope.id) {
        throw Errors.rule('ATTACHMENT_NOT_USABLE', 'Upload and verify the receipt first');
      }
      const count = await tx.attachment.count({
        where: { status: 'VERIFIED', expenseVersion: { expenseId } },
      });
      if (count >= MAX_RECEIPTS_PER_EXPENSE) throw Errors.rule('TOO_MANY_RECEIPTS', 'An expense can have up to 5 receipts');

      await tx.attachment.update({ where: { id: a.id }, data: { expenseVersionId: current.id } });
      await bumpScope(tx, scope.id, { type: 'RECEIPT_ADDED', expenseId, attachmentId: a.id });
      await audit(tx, actor, { action: 'RECEIPT_ADD', targetType: 'expense', targetId: expenseId, metadata: { attachmentId: a.id } });
      return this.listFor(tx, expenseId, actor.userId);
    });
  }

  /** BR-44/M31: a receipt on a private record. Owner only, never visible to anyone else. */
  linkToPersonal(actor: Actor, entryId: string, attachmentId: string) {
    return this.prisma.$transaction(async (tx) => {
      const entry = await tx.personalEntry.findUnique({ where: { id: entryId } });
      if (!entry || entry.ownerId !== actor.userId || entry.deletedAt) throw Errors.notFound('ENTRY_NOT_FOUND');
      const a = await tx.attachment.findUnique({ where: { id: attachmentId } });
      if (!a || a.ownerId !== actor.userId) throw Errors.notFound('ATTACHMENT_NOT_FOUND');
      if (a.personalEntryId === entryId) return this.listPersonalIn(tx, entryId, actor.userId);
      if (a.personalEntryId || a.expenseVersionId || a.claimId) {
        throw Errors.rule('ATTACHMENT_IN_USE', 'This receipt is already attached elsewhere');
      }
      if (a.status !== 'VERIFIED' || a.purpose !== 'RECEIPT' || a.scopeId !== null) {
        throw Errors.rule('ATTACHMENT_NOT_USABLE', 'Upload and verify the receipt first');
      }
      const count = await tx.attachment.count({ where: { status: 'VERIFIED', personalEntryId: entryId } });
      if (count >= MAX_RECEIPTS_PER_EXPENSE) throw Errors.rule('TOO_MANY_RECEIPTS', 'A record can have up to 5 receipts');
      await tx.attachment.update({ where: { id: a.id }, data: { personalEntryId: entryId } });
      await pushUserChange(tx, actor.userId, { type: 'PERSONAL_CHANGED', entryId });
      return this.listPersonalIn(tx, entryId, actor.userId);
    });
  }

  async listForPersonal(userId: string, entryId: string) {
    const entry = await this.prisma.personalEntry.findUnique({ where: { id: entryId } });
    if (!entry || entry.ownerId !== userId || entry.deletedAt) throw Errors.notFound('ENTRY_NOT_FOUND');
    return this.listPersonalIn(this.prisma, entryId, userId);
  }

  private async listPersonalIn(db: Pick<PrismaService, 'attachment'>, entryId: string, userId: string) {
    const rows = await db.attachment.findMany({ where: { status: 'VERIFIED', personalEntryId: entryId }, orderBy: { createdAt: 'asc' } });
    return { items: rows.map((a) => this.view(a, userId)) };
  }

  async listForExpense(userId: string, expenseId: string) {
    const expense = await this.prisma.expense.findUnique({ where: { id: expenseId } });
    if (!expense) throw Errors.notFound('EXPENSE_NOT_FOUND');
    await requireMember(this.prisma, expense.scopeId, userId).catch(() => {
      throw Errors.notFound('EXPENSE_NOT_FOUND');
    });
    return this.listFor(this.prisma, expenseId, userId);
  }

  /** A fresh short-lived read URL, only after re-checking current membership. */
  async readUrl(userId: string, attachmentId: string) {
    const a = await this.prisma.attachment.findUnique({ where: { id: attachmentId } });
    // Exports have their own download route, which re-checks scope access (BR-46).
    if (!a || a.status !== 'VERIFIED' || a.purpose !== 'RECEIPT') throw Errors.notFound('ATTACHMENT_NOT_FOUND');
    const allowed =
      a.ownerId === userId ||
      (a.scopeId !== null &&
        (await this.prisma.membership.findFirst({ where: { scopeId: a.scopeId, userId, status: 'ACTIVE' } })) !== null);
    if (!allowed) throw Errors.notFound('ATTACHMENT_NOT_FOUND');
    const expiresAt = new Date(Date.now() + READ_URL_SEC * 1000);
    return { url: await this.storage.signGet(a.objectKey, READ_URL_SEC), expiresAt, mimeType: a.mimeType };
  }

  /** The uploader or the group owner may remove a receipt. History of the expense is unaffected. */
  async remove(actor: Actor, attachmentId: string) {
    const removed = await this.prisma.$transaction(async (tx) => {
      const a = await tx.attachment.findUnique({ where: { id: attachmentId } });
      if (!a || a.status === 'DELETED' || a.purpose !== 'RECEIPT') throw Errors.notFound('ATTACHMENT_NOT_FOUND');
      if (!a.scopeId) {
        // Private record: only its owner, and nobody is told (M32).
        if (a.ownerId !== actor.userId) throw Errors.notFound('ATTACHMENT_NOT_FOUND');
        await tx.attachment.update({ where: { id: a.id }, data: { status: 'DELETED' } });
        await pushUserChange(tx, actor.userId, { type: 'PERSONAL_CHANGED', entryId: a.personalEntryId });
        return a;
      }
      const scope = await lockScope(tx, a.scopeId);
      const me = await requireMember(tx, scope.id, actor.userId).catch(() => {
        throw Errors.notFound('ATTACHMENT_NOT_FOUND');
      });
      if (a.ownerId !== actor.userId && me.role !== 'OWNER') throw Errors.forbidden('NOT_UPLOADER');
      await tx.attachment.update({ where: { id: a.id }, data: { status: 'DELETED' } });
      const version = a.expenseVersionId ? await tx.expenseVersion.findUnique({ where: { id: a.expenseVersionId } }) : null;
      await bumpScope(tx, scope.id, { type: 'RECEIPT_REMOVED', attachmentId: a.id, expenseId: version?.expenseId ?? null });
      await audit(tx, actor, { action: 'RECEIPT_REMOVE', targetType: 'attachment', targetId: a.id });
      return a;
    });
    // After commit; a failed delete leaves an orphan that the cleanup job retries.
    await this.storage.delete(removed.objectKey).catch((e: unknown) => this.logger.warn(`Delete failed for ${removed.id}: ${String(e)}`));
    return { attachmentId, status: 'DELETED' };
  }

  private async listFor(db: Pick<PrismaService, 'attachment'>, expenseId: string, userId: string) {
    const rows = await db.attachment.findMany({
      where: { status: 'VERIFIED', expenseVersion: { expenseId } },
      include: { owner: true },
      orderBy: { createdAt: 'asc' },
    });
    return { items: rows.map((a) => this.view(a, userId)) };
  }

  private view(
    a: { id: string; status: string; mimeType: string; byteSize: bigint; createdAt: Date; ownerId: string; owner?: { displayName: string | null } },
    userId: string,
  ) {
    return {
      attachmentId: a.id,
      status: a.status,
      mimeType: a.mimeType,
      byteSize: Number(a.byteSize),
      createdAt: a.createdAt,
      isMine: a.ownerId === userId,
      addedBy: a.owner?.displayName ?? null,
    };
  }
}
