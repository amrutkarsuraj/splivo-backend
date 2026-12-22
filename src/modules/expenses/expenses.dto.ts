import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

const PAISE = /^(0|[1-9][0-9]{0,17})$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export class PayerInputDto {
  @IsUUID()
  membershipId: string;

  @Matches(PAISE, { message: 'paidPaise must be an integer string' })
  paidPaise: string;
}

export class ParticipantInputDto {
  @IsUUID()
  membershipId: string;

  /** EQUAL: omit. EXACT: paise. PERCENT: basis points (1% = 100). SHARES: weight. */
  @IsOptional()
  @Matches(PAISE, { message: 'weight must be an integer string' })
  weight?: string;
}

export class ExpenseInputDto {
  @IsString()
  @Length(1, 120)
  title: string;

  @Matches(PAISE, { message: 'amountPaise must be an integer string' })
  amountPaise: string;

  @Matches(DATE, { message: 'expenseDate must be YYYY-MM-DD' })
  expenseDate: string;

  @IsUUID()
  categoryId: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;

  @IsIn(['EQUAL', 'EXACT', 'PERCENT', 'SHARES'])
  splitMethod: 'EQUAL' | 'EXACT' | 'PERCENT' | 'SHARES';

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => PayerInputDto)
  payers: PayerInputDto[];

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => ParticipantInputDto)
  participants: ParticipantInputDto[];
}

export class UpdateExpenseDto extends ExpenseInputDto {
  @IsInt()
  @Min(1)
  expectedRevision: number;

  /** BR-32: corrections need a reason. */
  @IsString()
  @Length(1, 500)
  reason: string;
}

export class ReverseExpenseDto {
  @IsInt()
  @Min(1)
  expectedRevision: number;

  @IsString()
  @Length(1, 500)
  reason: string;
}

export class ListExpensesQuery {
  @IsOptional()
  @Matches(DATE)
  from?: string;

  @IsOptional()
  @Matches(DATE)
  to?: string;

  @IsOptional()
  @IsUUID()
  categoryId?: string;

  @IsOptional()
  @IsUUID()
  payerMembershipId?: string;

  @IsOptional()
  @IsIn(['true', 'false'])
  includeReversed?: 'true' | 'false';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  limit?: number;

  /** Opaque cursor from the previous page. */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  cursor?: string;
}
