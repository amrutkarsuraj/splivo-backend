import { Inject, Injectable } from '@nestjs/common';
import type { ExportJob } from '@prisma/client';
import { DEFAULT_TZ, isoDate, localToday, parseRange, dateOnly } from '../../common/dates/local-date.js';
import { assertNotPaused } from '../../common/flags/flags.js';
import { Errors } from '../../common/http/errors.js';
import type { Actor } from '../../common/http/request-context.js';
import { withIdempotency } from '../../common/idempotency/idempotency.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { requireMember } from '../../common/scope/scope.helpers.js';
import { OBJECT_STORAGE, safeFilename, type ObjectStorage } from '../../common/storage/object-storage.js';
import { displayNameOf } from '../groups/groups.service.js';
import { GROUP_COLUMNS, PERSONAL_COLUMNS } from './export-builder.js';

const EXPORT_MAX_DAYS = 1100;
const MAX_OPEN_EXPORTS = 3;
const DOWNLOAD_URL_SEC = 5 * 60;

/** M40: private CSV jobs. Access is checked at request, while building, and at download (BR-46). */
@Injectable()
export class ExportsService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(OBJECT_STORAGE) private readonly storage: ObjectStorage,
  ) {}

  columns() {
    return { group: GROUP_COLUMNS, personal: PERSONAL_COLUMNS };
  }

  async request(actor: Actor, dto: { scopeId?: string; from: string; to: string }, operationKey: string | undefined) {
    await assertNotPaused(this.prisma, 'pause_exports', 'Exports are paused for a short while. Try again later.');
    return this.prisma.$transaction((tx) =>
      withIdempotency(tx, actor.userId, operationKey, { op: 'export.request', payload: dto }, async () => {
        const { from, to } = parseRange(dto.from, dto.to, EXPORT_MAX_DAYS);
        if (dto.scopeId) await requireMember(tx, dto.scopeId, actor.userId);
        const tz = (await tx.preference.findUnique({ where: { userId: actor.userId } }))?.timezone ?? DEFAULT_TZ;
        if (from > localToday(tz)) throw Errors.rule('RANGE_IN_FUTURE', 'Choose dates up to today');
        const open = await tx.exportJob.count({ where: { ownerId: actor.userId, status: { in: ['QUEUED', 'RUNNING'] } } });
        if (open >= MAX_OPEN_EXPORTS) throw Errors.tooMany('TOO_MANY_EXPORTS', 'Wait for your other exports to finish');
        const job = await tx.exportJob.create({
          data: { ownerId: actor.userId, scopeId: dto.scopeId ?? null, fromDate: dateOnly(from), toDate: dateOnly(to) },
        });
        await tx.job.create({ data: { kind: 'EXPORT_CSV', dedupeKey: `export:${job.id}`, payload: { exportId: job.id } } });
        return this.view(job, await this.titles(actor.userId, [job], tx));
      }),
    );
  }

  async list(userId: string) {
    const jobs = await this.prisma.exportJob.findMany({ where: { ownerId: userId }, orderBy: { createdAt: 'desc' }, take: 20 });
    const titles = await this.titles(userId, jobs);
    return { items: jobs.map((j) => this.view(j, titles)) };
  }

  async get(userId: string, id: string) {
    const job = await this.prisma.exportJob.findUnique({ where: { id } });
    if (!job || job.ownerId !== userId) throw Errors.notFound('EXPORT_NOT_FOUND');
    return this.view(job, await this.titles(userId, [job]));
  }

  /** A fresh short-lived link, only for the requester, and only while they can still see the group. */
  async downloadUrl(userId: string, id: string) {
    const job = await this.prisma.exportJob.findUnique({ where: { id }, include: { attachment: true, scope: { include: { group: true } } } });
    if (!job || job.ownerId !== userId) throw Errors.notFound('EXPORT_NOT_FOUND');
    if (job.status === 'EXPIRED' || (job.expiresAt && job.expiresAt < new Date())) {
      throw Errors.gone('EXPORT_EXPIRED', 'This export expired. Request a new one.');
    }
    if (job.status !== 'READY' || !job.attachment || job.attachment.status !== 'VERIFIED') {
      throw Errors.rule('EXPORT_NOT_READY', 'This export is not ready yet');
    }
    if (job.scopeId) {
      const m = await this.prisma.membership.findFirst({ where: { scopeId: job.scopeId, userId, status: 'ACTIVE' } });
      if (!m) throw Errors.forbidden('ACCESS_REVOKED', 'You are no longer a member of this group');
    }
    const label = job.scope?.group?.name ?? (job.scopeId ? 'friend' : 'personal');
    const filename = safeFilename(`splivo-${label}-${isoDate(job.fromDate)}-to-${isoDate(job.toDate)}.csv`);
    const url = await this.storage.signGet(job.attachment.objectKey, DOWNLOAD_URL_SEC, { filename, contentType: 'text/csv; charset=utf-8' });
    return { url, expiresAt: new Date(Date.now() + DOWNLOAD_URL_SEC * 1000), filename };
  }

  private async titles(userId: string, jobs: ExportJob[], db: Pick<PrismaService, 'scope'> = this.prisma) {
    const scopeIds = [...new Set(jobs.map((j) => j.scopeId).filter((s): s is string => !!s))];
    const scopes = await db.scope.findMany({
      where: { id: { in: scopeIds } }, include: { group: true, memberships: { include: { user: true } } },
    });
    return new Map(scopes.map((s) => [
      s.id,
      s.group?.name ?? displayNameOf(s.memberships.find((m) => m.userId !== userId)?.user ?? { displayName: 'Friend', status: 'ACTIVE' }),
    ]));
  }

  private view(j: ExportJob, titles: Map<string, string>) {
    const expired = j.status === 'EXPIRED' || (j.status === 'READY' && j.expiresAt !== null && j.expiresAt < new Date());
    return {
      exportId: j.id,
      scopeId: j.scopeId,
      scopeTitle: j.scopeId ? (titles.get(j.scopeId) ?? 'Group') : null,
      kind: j.scopeId ? 'GROUP' : 'PERSONAL',
      from: isoDate(j.fromDate),
      to: isoDate(j.toDate),
      status: expired ? 'EXPIRED' : j.status,
      createdAt: j.createdAt,
      expiresAt: j.expiresAt,
    };
  }
}
