import { IsIn, IsInt, IsOptional, IsUUID, Max, Min } from 'class-validator';

export const MAX_RECEIPT_BYTES = 5 * 1024 * 1024;

/** BR-12 / TDD §8: JPEG or PNG, at most 5 MB, compressed on the device first. */
export class CreateAttachmentDto {
  @IsIn(['RECEIPT'])
  purpose: 'RECEIPT';

  /** The group or friend scope; omit for a receipt on your own private record (M31). */
  @IsOptional()
  @IsUUID()
  scopeId?: string;

  @IsIn(['image/jpeg', 'image/png'])
  mimeType: 'image/jpeg' | 'image/png';

  @IsInt()
  @Min(1)
  @Max(MAX_RECEIPT_BYTES, { message: 'Receipts can be at most 5 MB' })
  byteSize: number;
}

export class LinkReceiptDto {
  @IsUUID()
  attachmentId: string;
}
