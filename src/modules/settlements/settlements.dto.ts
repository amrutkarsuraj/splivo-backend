import { IsIn, IsInt, IsOptional, IsString, IsUUID, Length, Matches, Min } from 'class-validator';

const PAISE = /^[1-9][0-9]{0,17}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** M25/M27: the debtor records a payment made outside the app. */
export class CreateClaimDto {
  @IsUUID()
  creditorMembershipId: string;

  @Matches(PAISE, { message: 'amountPaise must be a positive integer string' })
  amountPaise: string;

  @IsIn(['UPI', 'CASH', 'BANK'])
  method: 'UPI' | 'CASH' | 'BANK';

  /**
   * INITIATED: the payer is about to open a UPI app; nothing is reserved yet.
   * PENDING (default): "I have paid"; reserves capacity and asks the receiver.
   */
  @IsOptional()
  @IsIn(['INITIATED', 'PENDING'])
  stage?: 'INITIATED' | 'PENDING';

  @IsOptional()
  @Matches(DATE)
  paidDate?: string;

  /** Optional UTR / note. Never bank credentials. */
  @IsOptional()
  @IsString()
  @Length(1, 100)
  reference?: string;

  /** M25: the scope revision the form was built from. */
  @IsOptional()
  @IsInt()
  @Min(1)
  expectedRevision?: number;
}

/**
 * BR-26a: the receiver records money they got (cash, UPI or bank). It needs no second
 * confirmation: the only person it can disadvantage is the one recording it.
 */
export class RecordReceivedDto {
  @IsUUID()
  debtorMembershipId: string;

  @Matches(PAISE, { message: 'amountPaise must be a positive integer string' })
  amountPaise: string;

  @IsIn(['UPI', 'CASH', 'BANK'])
  method: 'UPI' | 'CASH' | 'BANK';

  @IsOptional()
  @Matches(DATE)
  paidDate?: string;

  @IsOptional()
  @IsString()
  @Length(1, 100)
  reference?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  expectedRevision?: number;
}

export class ClaimActionDto {
  @IsInt()
  @Min(1)
  expectedRevision: number;

  @IsOptional()
  @IsString()
  @Length(1, 500)
  reason?: string;
}

export class SubmitClaimDto extends ClaimActionDto {
  @IsOptional()
  @Matches(DATE)
  paidDate?: string;

  @IsOptional()
  @IsString()
  @Length(1, 100)
  reference?: string;
}

export class RejectClaimDto {
  @IsInt()
  @Min(1)
  expectedRevision: number;

  @IsString()
  @Length(1, 500)
  reason: string;
}

export class ReversalRequestDto {
  @IsString()
  @Length(1, 500)
  reason: string;
}

export class ListClaimsQuery {
  @IsOptional()
  @IsIn(['open', 'all'])
  status?: 'open' | 'all';
}

/** M42: remind someone who owes the caller. */
export class ReminderDto {
  @IsUUID()
  debtorMembershipId: string;
}
